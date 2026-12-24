import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { DashboardPage } from '../pom/DashboardPage.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';

const EXTERNAL_CAPTCHA_KEYS = new Set([
  'CapSolver',
  'AntiCaptcha',
  'YesCaptcha',
  'CapMonster',
  'SolveCaptcha',
  '2Captcha',
  'EzCaptcha',
  'apiKey',
  'key',
]);

function normalizeHealth(status) {
  if (!status || status === 'ready' || status === 'OK' || status === 'active') {
    return 'OK';
  }
  return status;
}

function assertValidEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new FlowApiError(
      'BAD_REQUEST',
      'A valid account email is required',
      HTTP_STATUS.BAD_REQUEST,
      { email },
    );
  }
  return email.trim();
}

/**
 * Domain service for Google Flow account lifecycle and local native-browser captcha stubs.
 */
export class AccountsService {
  /**
   * @param {object} deps
   * @param {object} deps.repos - Initialized SQLite repositories (`accounts`, etc.).
   * @param {object} [deps.profilePool] - ProfilePool instance for Chrome CDP attach/spawn.
   * @param {object} [deps.smartLocator] - Shared SmartLocator instance.
   * @param {Function} [deps.snifferFactory] - Optional `(page) => NetworkSniffer` factory.
   * @param {Function} [deps.dashboardFactory] - Optional `(ctx) => DashboardPage` factory.
   */
  constructor({
    repos,
    profilePool = null,
    smartLocator = null,
    snifferFactory = null,
    dashboardFactory = null,
  } = {}) {
    if (!repos?.accounts) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'AccountsService requires initialized repos.accounts',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    this.repos = repos;
    this.profilePool = profilePool;
    this.smartLocator = smartLocator;
    this.snifferFactory = snifferFactory ?? ((page) => new NetworkSniffer(page));
    this.dashboardFactory = dashboardFactory ?? ((ctx) => new DashboardPage(ctx));
    this.sniffers = new Map();
  }

  #getSniffer(email, page) {
    if (!this.sniffers.has(email)) {
      const sniffer = this.snifferFactory(page);
      if (sniffer && typeof sniffer.attach === 'function') {
        sniffer.attach(page);
      }
      this.sniffers.set(email, sniffer);
    }
    return this.sniffers.get(email);
  }

  /**
   * List all configured accounts from SQLite, keyed by email.
   */
  listAccounts() {
    const rows = this.repos.accounts.list();
    const result = {};

    for (const row of rows) {
      result[row.email] = {
        health: normalizeHealth(row.status),
        backend: 'flow',
        status: row.status,
        tier: row.tier ?? null,
        credits: row.credits ?? null,
        cdpPort: row.cdp_port ?? null,
        userDataDir: row.user_data_dir ?? null,
        isDefault: Boolean(row.is_default),
        updated: row.updated_at,
      };
    }

    return result;
  }

  /**
   * Register an account and spawn/attach its slim Chrome profile.
   */
  async registerAccount(payload = {}) {
    const email = assertValidEmail(payload.email);

    if (!this.profilePool) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'ProfilePool is required to register and attach an account',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const registerFn = typeof this.profilePool.register === 'function'
      ? this.profilePool.register.bind(this.profilePool)
      : this.profilePool.registerAccount?.bind(this.profilePool);
    const registration = registerFn(email, {
      userDataDir: payload.userDataDir,
      cdpPort: payload.cdpPort,
      headless: payload.headless,
      chromeExecutablePath: payload.chromeExecutablePath,
      extraFlags: payload.extraFlags,
    });

    const attached = await this.profilePool.attach(email, {
      userDataDir: registration.userDataDir,
      cdpPort: registration.cdpPort,
      headless: registration.headless,
      chromeExecutablePath: registration.chromeExecutablePath,
      extraFlags: registration.extraFlags,
      checkAuth: payload.checkAuth,
      spawnIfMissing: payload.spawnIfMissing,
    });

    const updated = this.repos.accounts.upsert({
      email,
      user_data_dir: attached.userDataDir ?? registration.userDataDir ?? null,
      cdp_port: attached.cdpPort ?? registration.cdpPort ?? null,
      status: 'OK',
      is_default: payload.isDefault ? 1 : 0,
    });

    return {
      email,
      health: 'OK',
      backend: 'flow',
      cdpPort: updated.cdp_port,
      userDataDir: updated.user_data_dir,
      attached: true,
      updated: updated.updated_at,
    };
  }

  /**
   * Get live credits, tier, and enabled models for an account via DashboardPage.
   */
  async getAccount(email, options = {}) {
    const cleanEmail = assertValidEmail(email);
    const existing = this.repos.accounts.get(cleanEmail);
    const attachedExisting = this.profilePool?.get?.(cleanEmail) ?? null;

    if (!existing && !attachedExisting) {
      throw new FlowApiError(
        'ACCOUNT_NOT_FOUND',
        `Account not found: ${cleanEmail}`,
        HTTP_STATUS.NOT_FOUND,
        { email: cleanEmail },
      );
    }

    if (!this.profilePool) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'ProfilePool is required to inspect live account details',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const profile = attachedExisting ?? (await this.profilePool.attach(cleanEmail, options));
    const sniffer = this.#getSniffer(cleanEmail, profile.page);
    const dashboard = this.dashboardFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    const info = await dashboard.getAccountInfo({
      refresh: options.refresh ?? false,
      wait: options.wait ?? true,
      timeoutMs: options.timeoutMs,
    });

    const liveEmail =
      typeof info.email === 'string' && info.email.includes('@')
        ? info.email.trim()
        : cleanEmail;

    let updated;
    if (liveEmail !== cleanEmail) {
      const liveExisting = this.repos.accounts.get(liveEmail);
      updated = this.repos.accounts.upsert({
        email: liveEmail,
        user_data_dir:
          liveExisting?.user_data_dir ?? existing?.user_data_dir ?? profile.userDataDir ?? null,
        cdp_port: liveExisting?.cdp_port ?? existing?.cdp_port ?? profile.cdpPort ?? null,
        tier: info.tier ?? liveExisting?.tier ?? existing?.tier ?? null,
        credits: info.credits ?? liveExisting?.credits ?? existing?.credits ?? null,
        status: 'OK',
        is_default: existing?.is_default || liveExisting?.is_default ? 1 : 0,
      });
      if (existing?.status === 'seeded') {
        this.repos.accounts.delete(cleanEmail);
      }
      if (sniffer && !this.sniffers.has(liveEmail)) {
        this.sniffers.set(liveEmail, sniffer);
      }
    } else {
      updated = this.repos.accounts.update(cleanEmail, {
        tier: info.tier ?? existing?.tier ?? null,
        credits: info.credits ?? existing?.credits ?? null,
        status: 'OK',
      });
    }

    return {
      email: liveEmail,
      name: info.name ?? null,
      health: 'OK',
      backend: 'flow',
      credits: {
        credits: info.credits ?? 0,
        userPaygateTier: info.tier ?? null,
      },
      models: {
        enabledModels: info.enabledModels ?? [],
      },
      updated: updated?.updated_at ?? new Date().toISOString(),
    };
  }

  /**
   * Detach any active Chrome profile and remove the account from SQLite.
   */
  async deleteAccount(email) {
    const cleanEmail = assertValidEmail(email);
    const existing = this.repos.accounts.get(cleanEmail);
    const attached = this.profilePool?.get?.(cleanEmail) ?? null;

    if (!existing && !attached) {
      throw new FlowApiError(
        'ACCOUNT_NOT_FOUND',
        `Account not found: ${cleanEmail}`,
        HTTP_STATUS.NOT_FOUND,
        { email: cleanEmail },
      );
    }

    if (attached && typeof this.profilePool.detach === 'function') {
      await this.profilePool.detach(cleanEmail);
    }
    this.sniffers.delete(cleanEmail);
    this.repos.accounts.delete(cleanEmail);

    return {
      deleted: true,
      email: cleanEmail,
    };
  }

  /**
   * Local schema-compatible stub reporting native-browser challenge handling.
   */
  getCaptchaProviders() {
    return {
      mode: 'native-browser',
      providers: ['native-browser'],
      freeCaptchaCredits: 300,
      balances: {
        'native-browser': {
          status: 'ok',
          checkedAt: new Date().toISOString(),
        },
      },
    };
  }

  /**
   * Local schema-compatible stub; refuses external solver keys.
   */
  setCaptchaProviders(payload = {}) {
    if (payload && typeof payload === 'object') {
      const forbidden = Object.keys(payload).filter((k) => EXTERNAL_CAPTCHA_KEYS.has(k));
      if (forbidden.length > 0) {
        throw new FlowApiError(
          'BAD_REQUEST',
          'External captcha solver keys are not supported in native-browser mode',
          HTTP_STATUS.BAD_REQUEST,
          { rejectedKeys: forbidden },
        );
      }
    }

    return {
      mode: 'native-browser',
      providers: ['native-browser'],
      updated: new Date().toISOString(),
    };
  }

  /**
   * Local schema-compatible captcha statistics stub for native-browser mode.
   */
  getCaptchaStats(filters = {}) {
    return {
      mode: 'native-browser',
      date: filters.date ?? new Date().toISOString().slice(0, 10),
      total: 0,
      provider_ranking: ['native-browser'],
      summary: {
        sample_size_by_provider: { 'native-browser': 0 },
        success_rate_by_provider: { 'native-browser': 100 },
        by_provider_and_type: {
          'native-browser': {
            image: { samples: 0, success_rate: 100 },
            video: { samples: 0, success_rate: 100 },
          },
        },
      },
      data: [],
    };
  }
}

export function createAccountsService(deps) {
  return new AccountsService(deps);
}
