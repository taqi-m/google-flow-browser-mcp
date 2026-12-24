import crypto from 'node:crypto';
import { FlowApiError, HTTP_STATUS } from './errors.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;

function safeJsonParse(raw) {
  if (!raw || typeof raw !== 'string') {
    return raw ?? null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Send a JSON POST webhook with a timeout and 1 retry on failure.
 */
async function postWebhookWithRetry(url, payload, timeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS, fetchImpl = fetch) {
  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        return { ok: true, status: res.status, attempts: attempt };
      }
      lastError = new Error(`Webhook responded with HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
  }

  return { ok: false, error: lastError, attempts: maxAttempts };
}

/**
 * Per-email FIFO job queue with cooperative heal pause/resume and replyUrl webhooks.
 */
export class JobQueue {
  constructor(repos, options = {}) {
    if (!repos?.jobs || !repos?.heals) {
      throw new Error('JobQueue requires initialized db repositories (jobs, heals)');
    }
    this.repos = repos;
    this.webhookTimeoutMs = options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onWebhookError = options.onWebhookError ?? null;

    // Map<email, Array<{ jobid, workerFn }>>
    this.queues = new Map();
    // Set<email> currently executing a worker
    this.activeEmails = new Set();
    // Map<healId, { jobid, resolve, reject }>
    this.pendingHeals = new Map();
    // Set<Promise> of in-flight webhook deliveries for clean shutdown/testing
    this.inflightWebhooks = new Set();
    // Map<email, Array<() => void>> idle waiters
    this.idleWaiters = new Map();
  }

  /**
   * Persist a job synchronously as 'created', enqueue it on the email's FIFO lane,
   * and return { jobid, status: 'created' } immediately.
   */
  enqueue(email, jobRecord, workerFn) {
    if (!email) {
      throw new FlowApiError('BAD_REQUEST', 'email is required to enqueue a job', HTTP_STATUS.BAD_REQUEST);
    }
    if (typeof workerFn !== 'function') {
      throw new FlowApiError('BAD_REQUEST', 'workerFn must be a function', HTTP_STATUS.BAD_REQUEST);
    }

    const jobid = jobRecord?.jobid ?? crypto.randomUUID();
    const persisted = this.repos.jobs.create({
      ...jobRecord,
      jobid,
      email,
      endpoint: jobRecord?.endpoint ?? 'unknown',
      status: 'created',
    });

    if (!this.queues.has(email)) {
      this.queues.set(email, []);
    }
    this.queues.get(email).push({ jobid, workerFn, job: persisted });

    // Schedule lane drain asynchronously so enqueue() returns synchronously
    queueMicrotask(() => {
      this.#drainEmailQueue(email);
    });

    return { jobid, status: 'created' };
  }

  /**
   * Suspend an active job in 'healing_required' state until resumeHeal() is called.
   */
  pauseForHeal(jobid, healPayload = {}) {
    const job = this.repos.jobs.get(jobid);
    if (!job) {
      throw new FlowApiError('JOB_NOT_FOUND', `Job not found: ${jobid}`, HTTP_STATUS.NOT_FOUND);
    }

    const healId = healPayload.heal_id ?? healPayload.healId ?? crypto.randomUUID();
    this.repos.heals.create({
      heal_id: healId,
      jobid,
      control_key: healPayload.control_key ?? healPayload.controlKey ?? 'unknown',
      status: 'pending',
      aria_snapshot: healPayload.aria_snapshot ?? healPayload.ariaSnapshot ?? null,
      screenshot_path: healPayload.screenshot_path ?? healPayload.screenshotPath ?? null,
      candidate_json: healPayload.candidate_json ?? healPayload.candidate ?? null,
      error_text: healPayload.error_text ?? healPayload.errorText ?? null,
    });

    this.repos.jobs.update(jobid, { status: 'healing_required' });

    return new Promise((resolve, reject) => {
      this.pendingHeals.set(healId, { jobid, resolve, reject });
    });
  }

  /**
   * Resume a paused job with a heal resolution or reject it.
   */
  resumeHeal(healId, resolution) {
    const pending = this.pendingHeals.get(healId);
    if (!pending) {
      throw new FlowApiError('HEAL_NOT_FOUND', `Pending heal not found: ${healId}`, HTTP_STATUS.NOT_FOUND);
    }

    this.pendingHeals.delete(healId);
    const isRejected = resolution instanceof Error || resolution?.rejected === true;

    this.repos.heals.update(healId, {
      status: isRejected ? 'rejected' : 'resolved',
      candidate_json: isRejected ? null : (resolution?.candidate ?? resolution ?? null),
      error_text: isRejected
        ? (resolution instanceof Error ? resolution.message : (resolution?.reason ?? 'Heal rejected'))
        : null,
    });

    this.repos.jobs.update(pending.jobid, { status: 'running' });

    if (isRejected) {
      const err =
        resolution instanceof Error
          ? resolution
          : new FlowApiError('HEALING_REQUIRED', resolution?.reason ?? 'Heal rejected', HTTP_STATUS.HEALING_REQUIRED);
      pending.reject(err);
      return;
    }

    pending.resolve(resolution);
  }

  /**
   * Wait until an email lane (or all lanes) and any pending webhooks are idle.
   */
  async waitForIdle(email) {
    if (email) {
      const hasWork = this.activeEmails.has(email) || (this.queues.get(email)?.length ?? 0) > 0;
      if (hasWork) {
        await new Promise((resolve) => {
          if (!this.idleWaiters.has(email)) {
            this.idleWaiters.set(email, []);
          }
          this.idleWaiters.get(email).push(resolve);
        });
      }
    } else {
      const emails = new Set([...this.activeEmails, ...this.queues.keys()]);
      await Promise.all([...emails].map((e) => this.waitForIdle(e)));
    }

    if (this.inflightWebhooks.size > 0) {
      await Promise.allSettled([...this.inflightWebhooks]);
    }
  }

  async #drainEmailQueue(email) {
    if (this.activeEmails.has(email)) {
      return;
    }

    const lane = this.queues.get(email);
    if (!lane || lane.length === 0) {
      this.#notifyIdle(email);
      return;
    }

    this.activeEmails.add(email);

    try {
      while (lane.length > 0) {
        const item = lane.shift();
        await this.#executeJob(item);
      }
    } finally {
      this.activeEmails.delete(email);
      if (lane.length === 0) {
        this.queues.delete(email);
        this.#notifyIdle(email);
      } else {
        queueMicrotask(() => this.#drainEmailQueue(email));
      }
    }
  }

  async #executeJob({ jobid, workerFn, job }) {
    this.repos.jobs.update(jobid, { status: 'running' });

    try {
      const result = await workerFn({
        jobid,
        email: job.email,
        job,
        pauseForHeal: (healPayload) => this.pauseForHeal(jobid, healPayload),
      });

      const updated = this.repos.jobs.update(jobid, {
        status: 'completed',
        response: result ?? null,
      });
      await this.#dispatchReplyWebhook(updated);
    } catch (err) {
      const errorPayload = {
        code: err?.code ?? 'INTERNAL_ERROR',
        message: err?.message ?? 'Job execution failed',
        statusCode: err?.statusCode ?? HTTP_STATUS.INTERNAL_ERROR,
        details: err?.details ?? {},
      };

      const updated = this.repos.jobs.update(jobid, {
        status: 'failed',
        error: errorPayload,
      });
      await this.#dispatchReplyWebhook(updated);
    }
  }

  async #dispatchReplyWebhook(jobRow) {
    if (!jobRow?.reply_url) {
      return;
    }

    const payload = {
      jobid: jobRow.jobid,
      email: jobRow.email,
      endpoint: jobRow.endpoint,
      status: jobRow.status,
      response: safeJsonParse(jobRow.response_json),
      error: safeJsonParse(jobRow.error_json),
      created_at: jobRow.created_at,
      updated_at: jobRow.updated_at,
    };

    const promise = postWebhookWithRetry(
      jobRow.reply_url,
      payload,
      this.webhookTimeoutMs,
      this.fetchImpl,
    ).then((res) => {
      if (!res.ok && this.onWebhookError) {
        this.onWebhookError(jobRow.jobid, res.error);
      }
    });

    this.inflightWebhooks.add(promise);
    try {
      await promise;
    } finally {
      this.inflightWebhooks.delete(promise);
    }
  }

  #notifyIdle(email) {
    const waiters = this.idleWaiters.get(email);
    if (!waiters || waiters.length === 0) {
      return;
    }
    this.idleWaiters.delete(email);
    for (const resolve of waiters) {
      resolve();
    }
  }
}
