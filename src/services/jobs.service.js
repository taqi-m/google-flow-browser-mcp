import { FlowApiError, HTTP_STATUS } from '../state/errors.js';

function safeJsonParse(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function inferJobType(endpoint = '') {
  if (endpoint.includes('video')) {
    return 'video';
  }
  if (endpoint.includes('image')) {
    return 'image';
  }
  if (endpoint.includes('asset')) {
    return 'asset';
  }
  return 'job';
}

function formatHeal(row) {
  if (!row) {
    return null;
  }
  return {
    healId: row.heal_id,
    jobid: row.jobid,
    controlKey: row.control_key,
    status: row.status,
    ariaSnapshot: row.aria_snapshot ?? null,
    screenshotPath: row.screenshot_path ?? null,
    candidate: safeJsonParse(row.candidate_json),
    errorText: row.error_text ?? null,
    createdAt: row.created_at,
  };
}

function formatJob(row, pendingHeal = null) {
  return {
    jobid: row.jobid,
    email: row.email,
    endpoint: row.endpoint,
    type: inferJobType(row.endpoint),
    status: row.status,
    created: row.created_at,
    updated: row.updated_at,
    request: safeJsonParse(row.request_json),
    response: safeJsonParse(row.response_json),
    error: safeJsonParse(row.error_json),
    heal: pendingHeal ? formatHeal(pendingHeal) : null,
  };
}

/**
 * Domain service for job queue inspection and cooperative AgentHealer resolution.
 */
export class JobsService {
  /**
   * @param {object} deps
   * @param {object} deps.repos - Initialized SQLite repositories (`jobs`, `heals`).
   * @param {object} [deps.jobQueue] - Active JobQueue instance.
   * @param {object} [deps.agentHealer] - Active AgentHealer instance.
   */
  constructor({ repos, jobQueue = null, agentHealer = null } = {}) {
    if (!repos?.jobs || !repos?.heals) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobsService requires initialized repos.jobs and repos.heals',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    this.repos = repos;
    this.jobQueue = jobQueue;
    this.agentHealer = agentHealer;
  }

  /**
   * List queue depth, active jobs, and pending heals.
   */
  listJobs(filters = {}) {
    const jobs = this.repos.jobs.list(filters);
    const stats = this.repos.jobs.stats();
    const pendingHeals = this.listPendingHeals();

    let queueDepth = 0;
    if (this.jobQueue?.queues instanceof Map) {
      for (const lane of this.jobQueue.queues.values()) {
        queueDepth += Array.isArray(lane) ? lane.length : 0;
      }
    }

    const activeEmails = this.jobQueue?.activeEmails
      ? [...this.jobQueue.activeEmails]
      : [];

    const activeJobs = jobs
      .filter((job) => job.status === 'created' || job.status === 'running' || job.status === 'healing_required')
      .map((job) => formatJob(job));

    return {
      queueDepth,
      activeEmails,
      activeJobs,
      pendingHeals,
      stats,
      jobs: jobs.map((job) => formatJob(job)),
    };
  }

  /**
   * Retrieve a single job record with parsed response/error and any active heal.
   */
  getJob(jobid) {
    if (!jobid || typeof jobid !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'jobid is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const row = this.repos.jobs.get(jobid);
    if (!row) {
      throw new FlowApiError(
        'JOB_NOT_FOUND',
        `Job not found: ${jobid}`,
        HTTP_STATUS.NOT_FOUND,
        { jobid },
      );
    }

    const heals = this.repos.heals.listByJob(jobid);
    const pendingHeal = heals.find((h) => h.status === 'pending') ?? heals.at(-1) ?? null;
    return formatJob(row, pendingHeal);
  }

  /**
   * List all pending UI heal requests, delegating to AgentHealer when present.
   */
  listPendingHeals() {
    const rows = this.agentHealer && typeof this.agentHealer.listPendingHeals === 'function'
      ? this.agentHealer.listPendingHeals()
      : this.repos.heals.listPending();

    return rows.map(formatHeal);
  }

  /**
   * Resolve or reject a pending UI heal via AgentHealer / JobQueue.
   */
  resolveHeal(healId, strategies) {
    if (!healId || typeof healId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'healId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const hasStrategies = Array.isArray(strategies)
      ? strategies.length > 0
      : Boolean(
        strategies
        && typeof strategies === 'object'
        && (strategies.rejected === true || Array.isArray(strategies.strategies) || strategies.type),
      );

    if (!hasStrategies) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'strategies must be a non-empty array or resolution object',
        HTTP_STATUS.BAD_REQUEST,
        { healId },
      );
    }

    if (this.agentHealer && typeof this.agentHealer.resolveHeal === 'function') {
      this.agentHealer.resolveHeal(healId, strategies);
    } else if (this.jobQueue && typeof this.jobQueue.resumeHeal === 'function') {
      const payload = Array.isArray(strategies) ? { strategies } : strategies;
      this.jobQueue.resumeHeal(healId, payload);
    } else {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'AgentHealer or JobQueue is required to resolve pending heals',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    return {
      healId,
      status: strategies?.rejected === true ? 'rejected' : 'resolved',
    };
  }
}

export function createJobsService(deps) {
  return new JobsService(deps);
}
