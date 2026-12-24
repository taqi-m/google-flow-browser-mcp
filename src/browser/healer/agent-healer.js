import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../../state/errors.js';
import { buildLocator, isLocatorUsable, validateGates } from './smart-locator.js';
import { PACKAGE_ROOT } from '../../config.js';

const DEFAULT_SCREENSHOTS_DIR = path.resolve(PACKAGE_ROOT, 'data', 'screenshots');
const DEFAULT_MAX_DRY_RUN_ATTEMPTS = 3;

/**
 * Format a human-readable verification rule from a registry entry's gates.
 */
function formatVerifyRule(entry) {
  if (entry?.verifyRule) {
    return entry.verifyRule;
  }
  const parts = [];
  if (entry?.verifyOpen) {
    parts.push(`verifyOpen=${JSON.stringify(entry.verifyOpen)}`);
  }
  if (entry?.mustNotOpen) {
    parts.push(`mustNotOpen=${JSON.stringify(entry.mustNotOpen)}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'Locator must resolve and be visible';
}

/**
 * Extract candidate strategy objects from an MCP sampling response or heal resolution payload.
 */
export function extractCandidateStrategies(response) {
  if (!response) {
    return [];
  }

  if (Array.isArray(response)) {
    return response.filter((item) => item && typeof item === 'object' && item.type);
  }

  if (typeof response === 'object') {
    if (Array.isArray(response.strategies)) {
      return response.strategies.filter((item) => item && typeof item === 'object' && item.type);
    }
    if (response.candidate && typeof response.candidate === 'object') {
      return extractCandidateStrategies(response.candidate);
    }
    if (response.strategy && typeof response.strategy === 'object' && response.strategy.type) {
      return [response.strategy];
    }
    if (response.type) {
      return [response];
    }

    const text =
      typeof response.content?.text === 'string'
        ? response.content.text
        : Array.isArray(response.content) && typeof response.content[0]?.text === 'string'
          ? response.content[0].text
          : null;

    if (text) {
      return extractCandidateStrategies(text);
    }
  }

  if (typeof response === 'string') {
    const trimmed = response.trim();
    const jsonMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonCandidate = jsonMatch ? jsonMatch[1].trim() : trimmed;
    try {
      const parsed = JSON.parse(jsonCandidate);
      return extractCandidateStrategies(parsed);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Cooperative UI self-healer supporting MCP `sampling/createMessage` and
 * `JobQueue.pauseForHeal` / `resumeHeal` with dry-run gate verification.
 */
export class AgentHealer {
  constructor(options = {}) {
    this.screenshotsDir = options.screenshotsDir
      ? path.resolve(options.screenshotsDir)
      : DEFAULT_SCREENSHOTS_DIR;
    this.samplingCallback = options.samplingCallback ?? null;
    this.jobQueue = options.jobQueue ?? null;
    this.repos = options.repos ?? options.jobQueue?.repos ?? null;
    this.maxDryRunAttempts = options.maxDryRunAttempts ?? DEFAULT_MAX_DRY_RUN_ATTEMPTS;
  }

  /**
   * Register or clear the MCP `sampling/createMessage` callback.
   */
  registerSamplingCallback(callback) {
    this.samplingCallback = typeof callback === 'function' ? callback : null;
  }

  /**
   * List pending heals from the database repository if configured.
   */
  listPendingHeals() {
    const healsRepo = this.repos?.heals ?? this.jobQueue?.repos?.heals;
    if (!healsRepo) {
      return [];
    }
    return healsRepo.listPending();
  }

  /**
   * Resume a paused heal with proposed strategy candidates.
   */
  resolveHeal(healId, strategies) {
    if (!this.jobQueue) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobQueue is required to resolve pending heals',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }
    const payload = Array.isArray(strategies) ? { strategies } : strategies;
    this.jobQueue.resumeHeal(healId, payload);
  }

  /**
   * Capture `page.locator('body').ariaSnapshot()` and a PNG screenshot under `data/screenshots/`.
   */
  async captureDiagnostics(page, key, healId) {
    let ariaSnapshot = '';
    if (page && typeof page.locator === 'function') {
      const body = page.locator('body');
      if (body && typeof body.ariaSnapshot === 'function') {
        ariaSnapshot = await body.ariaSnapshot();
      }
    }

    fs.mkdirSync(this.screenshotsDir, { recursive: true });
    const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const fileName = `${safeKey}-${Date.now()}-${healId.slice(0, 8)}.png`;
    const screenshotPath = path.join(this.screenshotsDir, fileName);

    if (page && typeof page.screenshot === 'function') {
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    return {
      ariaSnapshot,
      screenshotPath,
    };
  }

  /**
   * Dry-run proposed candidate strategies (up to `maxDryRunAttempts`, default 3)
   * against `verifyOpen` / `mustNotOpen` gates before accepting a winner.
   */
  async dryRunVerify(page, candidates, entry, vars = {}, options = {}) {
    const list = extractCandidateStrategies(candidates);
    const maxAttempts = Math.min(list.length, options.maxAttempts ?? this.maxDryRunAttempts);
    const timeoutMs = options.timeoutMs ?? 500;
    const errors = [];

    for (let i = 0; i < maxAttempts; i += 1) {
      const candidate = list[i];
      try {
        const locator = buildLocator(page, candidate, vars);
        const usable = await isLocatorUsable(locator, timeoutMs);
        if (!usable) {
          errors.push(`Attempt ${i + 1} (${candidate.type}): locator not visible/found`);
          continue;
        }

        if (typeof options.dryRunAction === 'function') {
          await options.dryRunAction(locator, candidate);
        }

        const gateResult = await validateGates(page, entry, vars, { timeoutMs });
        if (!gateResult.ok) {
          errors.push(`Attempt ${i + 1} (${candidate.type}): ${gateResult.reason}`);
          continue;
        }

        return {
          ok: true,
          winner: candidate,
          attempts: i + 1,
          errors,
        };
      } catch (err) {
        errors.push(`Attempt ${i + 1} (${candidate?.type ?? 'unknown'}): ${err.message}`);
      }
    }

    return {
      ok: false,
      winner: null,
      attempts: maxAttempts,
      errors,
    };
  }

  /**
   * Request candidate strategies via MCP `sampling/createMessage` if registered,
   * or pause the active job via `jobQueue.pauseForHeal` / throw `FlowApiError(428)`.
   */
  async heal({ page, key, entry, vars = {}, smartLocator, jobid, dryRunAction }) {
    const healId = crypto.randomUUID();
    const { ariaSnapshot, screenshotPath } = await this.captureDiagnostics(page, key, healId);

    const healPayload = {
      healId,
      controlKey: key,
      description: entry?.description ?? `UI control "${key}"`,
      verifyRule: formatVerifyRule(entry),
      ariaSnapshot,
      screenshotPath,
    };

    if (typeof this.samplingCallback === 'function') {
      const samplingResponse = await this.samplingCallback({
        method: 'sampling/createMessage',
        params: {
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: [
                  `Locate UI control "${key}" (${healPayload.description}).`,
                  `Verification rule: ${healPayload.verifyRule}`,
                  `ARIA snapshot:\n${ariaSnapshot}`,
                  'Return JSON with { "strategies": [ { "type": "role|aria|css|text", ... } ] }.',
                ].join('\n'),
              },
            },
          ],
          maxTokens: 512,
        },
        healPayload,
      });

      const verification = await this.dryRunVerify(
        page,
        samplingResponse,
        entry,
        vars,
        { dryRunAction },
      );

      if (verification.ok && verification.winner) {
        if (smartLocator) {
          smartLocator.prependStrategy(key, verification.winner);
        }
        return {
          healed: true,
          mode: 'mcp_sampling',
          healId,
          strategy: verification.winner,
          attempts: verification.attempts,
        };
      }
    }

    if (this.jobQueue && jobid) {
      const resolution = await this.jobQueue.pauseForHeal(jobid, healPayload);
      const verification = await this.dryRunVerify(
        page,
        resolution,
        entry,
        vars,
        { dryRunAction },
      );

      if (verification.ok && verification.winner) {
        if (smartLocator) {
          smartLocator.prependStrategy(key, verification.winner);
        }
        return {
          healed: true,
          mode: 'job_pause_resume',
          healId,
          strategy: verification.winner,
          attempts: verification.attempts,
        };
      }

      throw new FlowApiError(
        'HEALING_REQUIRED',
        `Proposed heal candidates for "${key}" failed dry-run verification`,
        HTTP_STATUS.HEALING_REQUIRED,
        {
          ...healPayload,
          dryRunErrors: verification.errors,
        },
      );
    }

    throw new FlowApiError(
      'HEALING_REQUIRED',
      `Healing required for control "${key}"`,
      HTTP_STATUS.HEALING_REQUIRED,
      healPayload,
    );
  }
}
