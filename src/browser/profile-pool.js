import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';

export const CORE_CHROME_FLAGS = Object.freeze([
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-allow-origins=*',
]);

export const SLIM_CHROME_FLAGS = Object.freeze([
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--disable-extensions',
  '--disk-cache-size=104857600',
  '--media-cache-size=52428800',
  '--remote-allow-origins=*',
]);

const DEFAULT_CDP_PORT = 9223;
const DEFAULT_LAUNCH_TIMEOUT_MS = 15000;
const DEFAULT_POLL_INTERVAL_MS = 200;

/**
 * Validate that a Chrome user-data-dir is isolated and NOT the default Chrome "User Data" directory.
 */
export function assertSafeUserDataDir(userDataDir) {
  if (!userDataDir || typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw new FlowApiError(
      'INVALID_PROFILE_DIR',
      'Chrome userDataDir must be a non-empty directory path',
      HTTP_STATUS.BAD_REQUEST,
      { userDataDir },
    );
  }

  const trimmed = userDataDir.trim().replace(/[\\/]+$/, '');
  const resolved = path.resolve(trimmed);
  const baseName = path.basename(resolved).toLowerCase();
  const normalizedForward = resolved.replace(/\\/g, '/').toLowerCase();

  if (
    baseName === 'user data'
    || normalizedForward.endsWith('/google/chrome/user data')
    || normalizedForward.endsWith('/google/chrome')
  ) {
    throw new FlowApiError(
      'INVALID_PROFILE_DIR',
      'Refusing to launch against default Chrome "User Data" directory; use an isolated directory such as "User Data-Flow"',
      HTTP_STATUS.BAD_REQUEST,
      { userDataDir },
    );
  }

  return resolved;
}

/**
 * Assemble Chrome CLI arguments including SLIM_CHROME_FLAGS, CDP port, and isolated userDataDir.
 */
export function buildChromeArgs({
  userDataDir,
  cdpPort = DEFAULT_CDP_PORT,
  headless = false,
  slimChromeFlags,
  extraFlags = [],
  startUrl = 'about:blank',
} = {}) {
  const safeDir = assertSafeUserDataDir(userDataDir);
  const baseFlags = Array.isArray(slimChromeFlags)
    ? [...CORE_CHROME_FLAGS, ...slimChromeFlags]
    : SLIM_CHROME_FLAGS;
  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${safeDir}`,
  ];

  for (const flag of baseFlags) {
    if (flag && !args.includes(flag)) {
      args.push(flag);
    }
  }

  if (headless) {
    args.push('--headless=new');
  }

  for (const flag of extraFlags) {
    if (flag && !args.includes(flag)) {
      args.push(flag);
    }
  }

  if (startUrl) {
    args.push(startUrl);
  }

  return args;
}

/**
 * Locate a Chrome executable on disk, preferring an explicit configured path.
 */
export function findChromeExecutable(configuredPath, existsSync = fs.existsSync) {
  if (configuredPath) {
    if (!existsSync(configuredPath)) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Configured Chrome executable not found: ${configuredPath}`,
        HTTP_STATUS.BAD_REQUEST,
        { chromeExecutablePath: configuredPath },
      );
    }
    return configuredPath;
  }

  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : null,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Verify that a Playwright page has not been redirected to accounts.google.com.
 */
export function ensureAuthenticated(page) {
  if (!page || typeof page.url !== 'function') {
    throw new FlowApiError(
      'AUTH_EXPIRED',
      'No active page available to verify Google authentication',
      HTTP_STATUS.UNAUTHORIZED,
    );
  }

  const currentUrl = page.url();
  let hostname = '';
  try {
    hostname = new URL(currentUrl).hostname.toLowerCase();
  } catch {
    hostname = '';
  }

  if (
    hostname === 'accounts.google.com'
    || hostname.endsWith('.accounts.google.com')
    || currentUrl.toLowerCase().includes('accounts.google.com')
  ) {
    throw new FlowApiError(
      'AUTH_EXPIRED',
      'Google Flow session expired; browser redirected to accounts.google.com',
      HTTP_STATUS.UNAUTHORIZED,
      { url: currentUrl },
    );
  }

  return true;
}

/**
 * Manages isolated slim Chrome CDP connections across multiple Google accounts.
 */
export class ProfilePool {
  constructor(options = {}) {
    this.config = options.config || {};
    this.db = options.db || null;
    this.chromium = options.chromium || null;
    this.spawnFn = options.spawnFn || spawn;
    this.fetchFn = options.fetchFn || fetch;
    this.existsSync = options.existsSync || fs.existsSync;
    this.mkdirSync = options.mkdirSync || fs.mkdirSync;
    this.registrations = new Map();
    this.profiles = new Map();
  }

  /**
   * Register account profile metadata (cdpPort, userDataDir) for later attach.
   */
  register(email, opts = {}) {
    if (!email || typeof email !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Account email is required to register a profile',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const existing = this.registrations.get(email) || {};
    const cdpPort = opts.cdpPort ?? existing.cdpPort ?? this.config.cdpPort ?? DEFAULT_CDP_PORT;
    const userDataDir = opts.userDataDir ?? existing.userDataDir ?? this.config.chromeUserDataDir;

    if (userDataDir) {
      assertSafeUserDataDir(userDataDir);
    }

    const record = {
      email,
      cdpPort,
      userDataDir,
      headless: opts.headless ?? existing.headless ?? this.config.headless ?? false,
      chromeExecutablePath: opts.chromeExecutablePath ?? existing.chromeExecutablePath ?? this.config.chromeExecutablePath,
      extraFlags: opts.extraFlags ?? existing.extraFlags ?? [],
    };

    this.registrations.set(email, record);

    if (this.db?.accounts?.upsert) {
      this.db.accounts.upsert({
        email,
        user_data_dir: userDataDir ?? null,
        cdp_port: cdpPort,
      });
    }

    return record;
  }

  /**
   * Check whether a Chrome CDP endpoint is responding on 127.0.0.1:<cdpPort>.
   */
  async isCdpReady(cdpPort) {
    try {
      const res = await this.fetchFn(`http://127.0.0.1:${cdpPort}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  /**
   * Poll http://127.0.0.1:<cdpPort>/json/version until Chrome CDP is ready.
   */
  async waitForCdpReady(
    cdpPort,
    { timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = {},
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isCdpReady(cdpPort)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new FlowApiError(
      'INTERNAL_ERROR',
      `Timed out waiting for Chrome CDP on 127.0.0.1:${cdpPort}`,
      HTTP_STATUS.INTERNAL_ERROR,
      { cdpPort, timeoutMs },
    );
  }

  /**
   * Attach to an existing Chrome CDP port or spawn slim Chrome for the given account.
   */
  async attach(email, opts = {}) {
    const accountEmail = email || this.config.expectedAccount || 'default';
    const existing = this.profiles.get(accountEmail);
    if (existing && (!existing.browser?.isConnected || existing.browser.isConnected())) {
      return existing;
    }

    const reg = this.registrations.get(accountEmail) || {};
    const dbAccount = this.db?.accounts?.get?.(accountEmail) || {};

    const cdpPort = opts.cdpPort ?? reg.cdpPort ?? dbAccount.cdp_port ?? this.config.cdpPort ?? DEFAULT_CDP_PORT;
    const userDataDir = opts.userDataDir ?? reg.userDataDir ?? dbAccount.user_data_dir ?? this.config.chromeUserDataDir;
    if (opts.userDataDir !== undefined) {
      assertSafeUserDataDir(opts.userDataDir);
    }
    const headless = opts.headless ?? reg.headless ?? this.config.headless ?? false;
    const chromeExecutablePath = opts.chromeExecutablePath ?? reg.chromeExecutablePath ?? this.config.chromeExecutablePath;
    const extraFlags = opts.extraFlags ?? reg.extraFlags ?? [];
    const spawnIfMissing = opts.spawnIfMissing ?? true;

    let spawnedProcess = null;
    const alreadyRunning = await this.isCdpReady(cdpPort);

    if (!alreadyRunning) {
      if (!spawnIfMissing) {
        throw new FlowApiError(
          'INTERNAL_ERROR',
          `No Chrome CDP instance listening on 127.0.0.1:${cdpPort}`,
          HTTP_STATUS.INTERNAL_ERROR,
          { email: accountEmail, cdpPort },
        );
      }

      const safeDir = assertSafeUserDataDir(userDataDir);
      this.mkdirSync(safeDir, { recursive: true });

      const executable = findChromeExecutable(chromeExecutablePath, this.existsSync);
      if (!executable) {
        throw new FlowApiError(
          'INTERNAL_ERROR',
          'Could not locate Chrome executable to launch slim browser',
          HTTP_STATUS.INTERNAL_ERROR,
          { email: accountEmail },
        );
      }

      const args = buildChromeArgs({
        userDataDir: safeDir,
        cdpPort,
        headless,
        slimChromeFlags: this.config.slimChromeFlags,
        extraFlags,
        startUrl: opts.startUrl || 'about:blank',
      });

      spawnedProcess = this.spawnFn(executable, args, {
        detached: true,
        stdio: 'ignore',
      });
      spawnedProcess?.unref?.();

      await this.waitForCdpReady(cdpPort, {
        timeoutMs: opts.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS,
        pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      });
    }

    const cdpUrl = `http://127.0.0.1:${cdpPort}`;
    const chromium = this.chromium || (await import('playwright')).chromium;
    const browser = await chromium.connectOverCDP(cdpUrl);
    const contexts = typeof browser.contexts === 'function' ? browser.contexts() : [];
    const context = contexts[0] || (await browser.newContext());
    const pages = typeof context.pages === 'function' ? context.pages() : [];
    const page = pages[0] || (await context.newPage());

    if (opts.checkAuth !== false) {
      ensureAuthenticated(page);
    }

    const entry = {
      email: accountEmail,
      cdpPort,
      userDataDir: userDataDir ? path.resolve(userDataDir) : null,
      browser,
      context,
      page,
      process: spawnedProcess,
      ownedProcess: Boolean(spawnedProcess),
      attachedAt: new Date().toISOString(),
    };

    this.profiles.set(accountEmail, entry);
    return entry;
  }

  /**
   * Verify authentication on a page (delegates to ensureAuthenticated).
   */
  ensureAuthenticated(page) {
    return ensureAuthenticated(page);
  }

  /**
   * Get an attached profile entry by email, or null if not attached.
   */
  get(email) {
    return this.profiles.get(email) || null;
  }

  /**
   * Get an attached profile entry or throw FlowApiError(ACCOUNT_NOT_FOUND, 404).
   */
  require(email) {
    const entry = this.get(email);
    if (!entry) {
      throw new FlowApiError(
        'ACCOUNT_NOT_FOUND',
        `No attached browser profile for account: ${email}`,
        HTTP_STATUS.NOT_FOUND,
        { email },
      );
    }
    return entry;
  }

  /**
   * List all registered and attached profiles.
   */
  list() {
    const emails = new Set([...this.registrations.keys(), ...this.profiles.keys()]);
    const result = [];
    for (const email of emails) {
      const reg = this.registrations.get(email);
      const active = this.profiles.get(email);
      result.push({
        email,
        cdpPort: active?.cdpPort ?? reg?.cdpPort ?? null,
        userDataDir: active?.userDataDir ?? reg?.userDataDir ?? null,
        connected: Boolean(active && (!active.browser?.isConnected || active.browser.isConnected())),
        ownedProcess: Boolean(active?.ownedProcess),
        attachedAt: active?.attachedAt ?? null,
      });
    }
    return result;
  }

  /**
   * Detach a profile's CDP connection (and optionally terminate an owned Chrome process).
   */
  async detach(email, { closeBrowser = false } = {}) {
    const entry = this.profiles.get(email);
    if (!entry) {
      return false;
    }

    this.profiles.delete(email);

    try {
      await entry.browser?.close?.();
    } catch {
      // Ignore disconnect errors on already-closed browsers
    }

    if (closeBrowser && entry.ownedProcess && entry.process) {
      try {
        entry.process.kill();
      } catch {
        // Ignore if process already exited
      }
    }

    return true;
  }

  /**
   * Detach all active profiles.
   */
  async detachAll(options = {}) {
    const emails = [...this.profiles.keys()];
    for (const email of emails) {
      await this.detach(email, options);
    }
  }
}
