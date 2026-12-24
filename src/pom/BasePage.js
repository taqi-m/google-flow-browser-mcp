import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { SmartLocator } from '../browser/healer/smart-locator.js';
import { ensureAuthenticated } from '../browser/profile-pool.js';
import { PACKAGE_ROOT } from '../config.js';

const DEFAULT_FLOW_URL = 'https://flow.google.com';
const DEFAULT_SCREENSHOTS_DIR = path.resolve(PACKAGE_ROOT, 'data', 'screenshots');
const ACTIVE_ATTR_TRUE = new Set(['true', 'active', 'checked', 'selected']);
const ACTIVE_ATTR_FALSE = new Set(['false', 'inactive', 'unchecked']);

/**
 * Base Page Object providing navigation, SmartLocator `ui()` resolution,
 * pre-flight mode lock (`assertMode`), toast/error capture, modal dismissal,
 * and NetworkSniffer wait helpers.
 */
export class BasePage {
  /**
   * @param {object} context
   * @param {import('playwright').Page} context.page - Playwright Page instance.
   * @param {SmartLocator} [context.smartLocator] - SmartLocator instance.
   * @param {NetworkSniffer} [context.sniffer] - NetworkSniffer instance.
   * @param {string} [context.baseUrl] - Base Flow URL.
   * @param {string} [context.screenshotsDir] - Directory for diagnostic screenshots.
   * @param {string} [context.jobid] - Active job ID for healer context.
   */
  constructor({
    page,
    smartLocator = null,
    sniffer = null,
    baseUrl = DEFAULT_FLOW_URL,
    screenshotsDir = DEFAULT_SCREENSHOTS_DIR,
    jobid = null,
  } = {}) {
    if (!page) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'BasePage requires a Playwright page instance',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    this.page = page;
    this.smartLocator = smartLocator ?? new SmartLocator();
    this.sniffer = sniffer ?? new NetworkSniffer(page);
    this.baseUrl = String(baseUrl || DEFAULT_FLOW_URL).replace(/\/+$/, '');
    this.screenshotsDir = screenshotsDir;
    this.jobid = jobid;
    this._activeMode = null;

    if (this.sniffer && typeof this.sniffer.attach === 'function') {
      this.sniffer.attach(page);
    }
  }

  /**
   * Resolve a UI control through SmartLocator using `config/selectors.registry.json`.
   * @param {string} key - Control key in selectors.registry.json.
   * @param {Record<string, unknown>} [vars={}] - Template variables for selector interpolation.
   * @param {object} [options={}] - SmartLocator resolution options.
   * @returns {Promise<import('playwright').Locator>}
   */
  async ui(key, vars = {}, options = {}) {
    const resolveOptions = this.jobid && !options.jobid
      ? { ...options, jobid: this.jobid }
      : options;
    return this.smartLocator.resolve(this.page, key, vars, resolveOptions);
  }

  /**
   * Resolve an optional UI control, returning `null` if the key is unregistered
   * or cannot be found without failing the caller.
   * @param {string} key - Control key in selectors.registry.json.
   * @param {Record<string, unknown>} [vars={}] - Template variables.
   * @param {object} [options={}] - SmartLocator resolution options.
   * @returns {Promise<import('playwright').Locator | null>}
   */
  async uiOptional(key, vars = {}, options = {}) {
    try {
      return await this.ui(key, vars, {
        timeoutMs: 300,
        ...options,
      });
    } catch (err) {
      if (
        err instanceof FlowApiError
        && (err.code === 'NOT_FOUND' || err.code === 'HEALING_REQUIRED')
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Build an absolute Flow URL from a relative path or full URL.
   * @param {string} [pathOrUrl='/']
   * @returns {string}
   */
  resolveUrl(pathOrUrl = '/') {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      return pathOrUrl;
    }
    const normalized = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    return `${this.baseUrl}${normalized}`;
  }

  /**
   * Return the current page URL if available.
   * @returns {string}
   */
  currentUrl() {
    return typeof this.page.url === 'function' ? this.page.url() : '';
  }

  /**
   * Navigate to a relative Flow route or absolute URL and verify authentication.
   * @param {string} [pathOrUrl='/']
   * @param {object} [options={}]
   * @returns {Promise<string>} Final page URL.
   */
  async navigate(pathOrUrl = '/', options = {}) {
    const targetUrl = this.resolveUrl(pathOrUrl);
    await this.page.goto(targetUrl, {
      waitUntil: options.waitUntil ?? 'domcontentloaded',
      timeout: options.timeoutMs ?? 30000,
    });

    if (options.checkAuth !== false) {
      await ensureAuthenticated(this.page);
    }

    return this.currentUrl();
  }

  /**
   * Track the active UI mode locally (e.g. after switching mode in settings).
   * @param {string | null} mode
   */
  setActiveMode(mode) {
    this._activeMode = mode ? String(mode).trim() : null;
  }

  /**
   * Pre-flight credit-spend lock: assert that the active UI mode (and optional
   * model/ratio) matches `expectedMode` before any credit-spending click.
   * Throws `FlowApiError('PREFLIGHT_MISMATCH', ..., 409)` on mismatch.
   * @param {string} expectedMode - Expected mode ('Image' | 'Video' | 'Agent').
   * @param {object} [options={}]
   * @param {string} [options.currentMode] - Explicit current mode override.
   * @param {string} [options.modelLabel] - Optional expected model label.
   * @param {string} [options.ratio] - Optional expected aspect ratio.
   * @param {number} [options.timeoutMs] - Locator lookup timeout.
   * @returns {Promise<{ mode: string, verifiedBy: string }>}
   */
  async assertMode(expectedMode, options = {}) {
    if (!expectedMode || typeof expectedMode !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'assertMode requires a non-empty expectedMode',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const expected = expectedMode.trim();
    const knownMode = options.currentMode ?? this._activeMode;

    if (knownMode && knownMode.toLowerCase() !== expected.toLowerCase()) {
      throw new FlowApiError(
        'PREFLIGHT_MISMATCH',
        `Pre-flight mode mismatch: expected "${expected}", active "${knownMode}"`,
        HTTP_STATUS.CONFLICT,
        { expectedMode: expected, actualMode: knownMode },
      );
    }

    const modeLocator = await this.ui(
      'settings.modeOption',
      { mode: expected },
      { timeoutMs: options.timeoutMs, skipVerifyOpen: true },
    );

    const state = await this.#readSelectionState(modeLocator);

    if (state === 'inactive') {
      throw new FlowApiError(
        'PREFLIGHT_MISMATCH',
        `Pre-flight mode mismatch: "${expected}" is not active`,
        HTTP_STATUS.CONFLICT,
        { expectedMode: expected, actualMode: knownMode ?? null },
      );
    }

    if (state === 'unknown' && !knownMode) {
      throw new FlowApiError(
        'PREFLIGHT_MISMATCH',
        `Pre-flight mode could not be confirmed active for "${expected}"`,
        HTTP_STATUS.CONFLICT,
        { expectedMode: expected, actualMode: null },
      );
    }

    if (options.modelLabel) {
      await this.#assertOptionActive('settings.modelOption', { modelLabel: options.modelLabel }, 'model', options);
    }

    if (options.ratio) {
      await this.#assertOptionActive('settings.ratioOption', { ratio: options.ratio }, 'ratio', options);
    }

    this._activeMode = expected;
    return {
      mode: expected,
      verifiedBy: state === 'active' ? 'locator' : 'state',
    };
  }

  async #assertOptionActive(controlKey, vars, label, options = {}) {
    const locator = await this.ui(controlKey, vars, {
      timeoutMs: options.timeoutMs,
      skipVerifyOpen: true,
    });
    const state = await this.#readSelectionState(locator);
    if (state === 'inactive') {
      throw new FlowApiError(
        'PREFLIGHT_MISMATCH',
        `Pre-flight ${label} mismatch: "${Object.values(vars)[0]}" is not active`,
        HTTP_STATUS.CONFLICT,
        { [label]: Object.values(vars)[0] },
      );
    }
  }

  async #readSelectionState(locator) {
    if (!locator) {
      return 'unknown';
    }

    const attrs = ['aria-selected', 'aria-pressed', 'aria-checked', 'data-state', 'data-active'];
    if (typeof locator.getAttribute === 'function') {
      for (const attr of attrs) {
        try {
          const val = await locator.getAttribute(attr);
          if (val == null) {
            continue;
          }
          const normalized = String(val).trim().toLowerCase();
          if (ACTIVE_ATTR_TRUE.has(normalized)) {
            return 'active';
          }
          if (ACTIVE_ATTR_FALSE.has(normalized)) {
            return 'inactive';
          }
        } catch {
          // Ignore attribute read errors and continue checking other attributes.
        }
      }
    }

    if (typeof locator.isChecked === 'function') {
      try {
        const checked = await locator.isChecked();
        return checked ? 'active' : 'inactive';
      } catch {
        // Not a checkable input.
      }
    }

    return 'unknown';
  }

  /**
   * Read the current toast or error banner text through SmartLocator.
   * Captures a diagnostic screenshot when an error toast is detected.
   * @param {object} [options={}]
   * @param {string} [options.toastKey='common.toast']
   * @param {string} [options.errorKey='common.errorToast']
   * @param {boolean} [options.captureOnError=true]
   * @returns {Promise<{ text: string, isError: boolean, screenshotPath: string | null } | null>}
   */
  async readToast(options = {}) {
    const errorLocator = await this.uiOptional(
      options.errorKey ?? 'common.errorToast',
      {},
      { timeoutMs: options.timeoutMs ?? 250 },
    );

    if (errorLocator) {
      const text = await this.#readLocatorText(errorLocator);
      let screenshotPath = null;
      if (options.captureOnError !== false) {
        screenshotPath = await this.captureDiagnosticScreenshot('error-toast');
      }
      return { text, isError: true, screenshotPath };
    }

    const toastLocator = await this.uiOptional(
      options.toastKey ?? 'common.toast',
      {},
      { timeoutMs: options.timeoutMs ?? 250 },
    );

    if (!toastLocator) {
      return null;
    }

    const text = await this.#readLocatorText(toastLocator);
    const isError = /error|failed|unable|limit|quota|denied/i.test(text);
    let screenshotPath = null;
    if (isError && options.captureOnError !== false) {
      screenshotPath = await this.captureDiagnosticScreenshot('error-toast');
    }

    return { text, isError, screenshotPath };
  }

  /**
   * Alias for `readToast` returning only error toast details when an error is shown.
   * @param {object} [options={}]
   * @returns {Promise<{ text: string, screenshotPath: string | null } | null>}
   */
  async readError(options = {}) {
    const toast = await this.readToast(options);
    if (!toast || !toast.isError) {
      return null;
    }
    return {
      text: toast.text,
      screenshotPath: toast.screenshotPath,
    };
  }

  async #readLocatorText(locator) {
    if (!locator) {
      return '';
    }
    if (typeof locator.innerText === 'function') {
      try {
        return (await locator.innerText()).trim();
      } catch {
        // Fallback to textContent.
      }
    }
    if (typeof locator.textContent === 'function') {
      try {
        return ((await locator.textContent()) ?? '').trim();
      } catch {
        return '';
      }
    }
    return '';
  }

  /**
   * Capture a diagnostic PNG screenshot under `data/screenshots/`.
   * @param {string} [label='diagnostic']
   * @returns {Promise<string | null>}
   */
  async captureDiagnosticScreenshot(label = 'diagnostic') {
    if (typeof this.page.screenshot !== 'function') {
      return null;
    }

    try {
      fs.mkdirSync(this.screenshotsDir, { recursive: true });
      const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]+/g, '-');
      const filePath = path.join(this.screenshotsDir, `${safeLabel}-${Date.now()}.png`);
      await this.page.screenshot({ path: filePath, fullPage: false });
      return filePath;
    } catch {
      return null;
    }
  }

  /**
   * Dismiss an open modal or dialog via SmartLocator close button or Escape fallback.
   * @param {object} [options={}]
   * @param {string} [options.closeKey='common.modalCloseButton']
   * @param {boolean} [options.escapeFallback=true]
   * @returns {Promise<boolean>} Whether a dismissal action was performed.
   */
  async dismissModal(options = {}) {
    const closeBtn = await this.uiOptional(
      options.closeKey ?? 'common.modalCloseButton',
      {},
      { timeoutMs: options.timeoutMs ?? 300 },
    );

    if (closeBtn) {
      await closeBtn.click();
      return true;
    }

    if (options.escapeFallback !== false && this.page.keyboard?.press) {
      await this.page.keyboard.press('Escape');
      return true;
    }

    return false;
  }

  /**
   * Wait for the next NetworkSniffer RPC event matching `rpcId`.
   * @param {string} rpcId - Google Flow batchexecute RPC ID.
   * @param {Function | number} [predicate] - Optional payload predicate or timeout.
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<object>}
   */
  async waitForRpc(rpcId, predicate = () => true, timeoutMs = 30000) {
    return this.sniffer.waitForRpc(rpcId, predicate, timeoutMs);
  }

  /**
   * Return the most recently captured NetworkSniffer event for `rpcId`.
   * @param {string} rpcId
   * @returns {object | null}
   */
  getLatestRpc(rpcId) {
    return this.sniffer.getLatestRpc(rpcId);
  }

  /**
   * Return all captured NetworkSniffer events for `rpcId`.
   * @param {string} rpcId
   * @returns {object[]}
   */
  getRpcHistory(rpcId) {
    return this.sniffer.getRpcHistory(rpcId);
  }

  /**
   * Wait until at least `minCount` `/asb/` media URLs have been captured.
   * @param {number} [timeoutMs=60000]
   * @param {object} [options={}]
   * @returns {Promise<string[]>}
   */
  async waitForMediaUrls(timeoutMs = 60000, options = {}) {
    return this.sniffer.waitForMediaUrls(timeoutMs, options);
  }

  /**
   * Wait for `vrrFtb` workflow status RPC.
   * @param {Function} [predicate]
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<object>}
   */
  async waitForWorkflowStatus(predicate = () => true, timeoutMs = 45000) {
    return Promise.race([
      this.waitForRpc('vrrFtb', predicate, timeoutMs),
      this.waitForRpc('as29s', predicate, timeoutMs),
    ]);
  }

  /**
   * Wait for `bOKtO` workflow results RPC.
   * @param {Function} [predicate]
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<object>}
   */
  async waitForResults(predicate = () => true, timeoutMs = 30000) {
    return this.waitForRpc('bOKtO', predicate, timeoutMs);
  }

  /**
   * Wait for `as29s` media list RPC.
   * @param {Function} [predicate]
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<object>}
   */
  async waitForMedia(predicate = () => true, timeoutMs = 30000) {
    return this.waitForRpc('as29s', predicate, timeoutMs);
  }
}
