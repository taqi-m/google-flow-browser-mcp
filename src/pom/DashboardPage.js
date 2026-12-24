import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

function findFirstString(node, predicate) {
  if (typeof node === 'string') {
    return predicate(node) ? node : null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstString(item, predicate);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      const found = findFirstString(value, predicate);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

function findFirstNumber(node) {
  if (typeof node === 'number' && Number.isFinite(node)) {
    return node;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstNumber(item);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      const found = findFirstNumber(value);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

function normalizeProfilePayload(payload) {
  if (!payload) {
    return { email: null, name: null, tier: null };
  }
  if (!Array.isArray(payload) && typeof payload === 'object') {
    return {
      email: payload.email ?? findFirstString(payload, (s) => s.includes('@')),
      name: payload.name ?? payload.displayName ?? null,
      tier: payload.tier ?? payload.plan ?? null,
    };
  }
  const email = findFirstString(payload, (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
  const tier = findFirstString(payload, (s) => /pro|ultra|free|plus|enterprise|tier/i.test(s));
  const name = findFirstString(payload, (s) => s !== email && s !== tier && s.length > 1 && !s.startsWith('http'));
  return { email, name, tier };
}

function normalizeCreditsPayload(payload) {
  if (!payload) {
    return { credits: null, tier: null };
  }
  if (!Array.isArray(payload) && typeof payload === 'object') {
    const credits = typeof payload.credits === 'number'
      ? payload.credits
      : (typeof payload.remaining === 'number' ? payload.remaining : findFirstNumber(payload));
    return {
      credits,
      tier: payload.tier ?? payload.plan ?? null,
    };
  }
  return {
    credits: findFirstNumber(payload),
    tier: findFirstString(payload, (s) => /pro|ultra|free|plus|enterprise|tier/i.test(s)),
  };
}

function normalizeEnabledModelsPayload(payload) {
  if (!payload) {
    return [];
  }
  if (Array.isArray(payload) && payload.every((item) => typeof item === 'string')) {
    return [...payload];
  }
  if (!Array.isArray(payload) && typeof payload === 'object') {
    if (Array.isArray(payload.models)) {
      return payload.models;
    }
    return Object.keys(payload);
  }
  const collected = [];
  const visit = (node) => {
    if (typeof node === 'string' && node.trim()) {
      collected.push(node.trim());
    } else if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
    } else if (node && typeof node === 'object') {
      for (const value of Object.values(node)) {
        visit(value);
      }
    }
  };
  visit(payload);
  return [...new Set(collected)];
}

function normalizeProjectRecord(entry) {
  if (!entry) {
    return null;
  }
  if (typeof entry === 'string') {
    return { projectId: entry, title: null, updatedAt: null, createdAt: null, raw: entry };
  }
  if (!Array.isArray(entry) && typeof entry === 'object') {
    const projectId = entry.projectId ?? entry.id ?? null;
    if (!projectId) {
      return null;
    }
    return {
      projectId: String(projectId),
      title: entry.title ?? entry.name ?? null,
      updatedAt: entry.updatedAt ?? null,
      createdAt: entry.createdAt ?? null,
      raw: entry,
    };
  }
  if (Array.isArray(entry)) {
    const projectId = typeof entry[0] === 'string' ? entry[0] : findFirstString(entry, (s) => /^[a-zA-Z0-9_-]{8,}$/.test(s));
    if (!projectId) {
      return null;
    }
    const title = typeof entry[1] === 'string'
      ? entry[1]
      : (Array.isArray(entry[1]) && typeof entry[1][0] === 'string' ? entry[1][0] : null);
    return {
      projectId,
      title,
      updatedAt: null,
      createdAt: null,
      raw: entry,
    };
  }
  return null;
}

function normalizeProjectsPayload(payload) {
  if (!payload) {
    return [];
  }
  const list = Array.isArray(payload)
    ? (Array.isArray(payload[0]) && typeof payload[0][0] !== 'string' ? payload[0] : payload)
    : (Array.isArray(payload.projects) ? payload.projects : []);

  const projects = [];
  for (const item of list) {
    const normalized = normalizeProjectRecord(item);
    if (normalized) {
      projects.push(normalized);
    }
  }
  return projects;
}

function extractProjectIdFromUrl(url) {
  const match = String(url || '').match(/\/project\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * Page Object for the Google Flow dashboard (`/`), providing sniffer-backed
 * account tier/credits inspection and project list/create/rename/delete actions.
 */
export class DashboardPage extends BasePage {
  async #ensureProjectsTab(options = {}) {
    if (!this.page || typeof this.page.locator !== 'function') {
      return;
    }

    const newProjVisible = await this.page
      .locator('button:has-text("New project"), flow-project-card')
      .first()
      .isVisible()
      .catch(() => false);
    if (newProjVisible) {
      return;
    }

    let projectsTab = await this.uiOptional('dashboard.projectsTab', {}, {
      timeoutMs: options.timeoutMs ?? 5000,
    });
    if (!projectsTab && typeof this.page.getByRole === 'function') {
      const roleTab = this.page.getByRole('tab', { name: 'Projects' }).first();
      if (await roleTab.isVisible().catch(() => false)) {
        projectsTab = roleTab;
      }
    }

    if (projectsTab && typeof projectsTab.click === 'function') {
      await projectsTab.click();
      if (typeof this.page.waitForSelector === 'function') {
        await this.page.waitForSelector('flow-project-card, button:has-text("New project")', {
          timeout: options.timeoutMs ?? 15000,
        }).catch(() => null);
      }
    }
  }

  /**
   * Read credits from the `Account details` -> `Account settings` UI dialog.
   * @param {object} [options={}]
   * @returns {Promise<number | null>}
   */
  async readCreditsFromUi(options = {}) {
    if (!this.page) {
      return null;
    }

    let accountBtn = await this.uiOptional('dashboard.accountDetailsButton', {}, {
      timeoutMs: options.timeoutMs ?? 5000,
    });
    if (!accountBtn && typeof this.page.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Account details' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        accountBtn = roleBtn;
      }
    }
    if (!accountBtn) {
      return null;
    }

    await accountBtn.click();
    await this.page.waitForTimeout?.(250);

    let credits = null;
    try {
      let dialog = await this.uiOptional('dashboard.accountSettingsDialog', {}, { timeoutMs: 3000 });
      if (!dialog && typeof this.page.getByRole === 'function') {
        const roleDialog = this.page.getByRole('dialog', { name: 'Account settings' }).first();
        if (await roleDialog.isVisible().catch(() => false)) {
          dialog = roleDialog;
        }
      }
      if (dialog && typeof dialog.textContent === 'function') {
        const text = (await dialog.textContent()) ?? '';
        const match = text.match(/([\d,]+)\s+Google Flow credits/i);
        if (match) {
          credits = Number(match[1].replace(/,/g, ''));
        }
      }
    } finally {
      await this.dismissModal({ escapeFallback: true }).catch(() => null);
    }

    return Number.isFinite(credits) ? credits : null;
  }

  /**
   * Open the Flow dashboard root route.
   * @param {object} [options={}]
   * @returns {Promise<string>}
   */
  async open(options = {}) {
    const url = await this.navigate('/', options);
    if (options.waitForReady !== false && typeof this.page?.waitForSelector === 'function') {
      await this.page.waitForSelector('flow-project-card, button:has-text("New project"), [role="tab"]', {
        timeout: options.timeoutMs ?? 15000,
      }).catch(() => null);
      if (options.projectsTab !== false) {
        await this.#ensureProjectsTab(options);
      }
    }
    return url;
  }

  /**
   * Read account profile (`o30O0e`), credits/tier (`nzlxg`), and enabled models (`yBhWQ`)
   * from NetworkSniffer.
   * @param {object} [options={}]
   * @param {boolean} [options.refresh=false] - Navigate to `/` before reading.
   * @param {boolean} [options.wait=true] - Wait for missing RPCs when not yet cached.
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ email: string | null, name: string | null, tier: string | null, credits: number | null, enabledModels: unknown[], raw: object }>}
   */
  async getAccountInfo(options = {}) {
    const timeoutMs = options.timeoutMs ?? 15000;
    if (options.refresh) {
      await this.open(options);
    }

    let profileEvent = this.getLatestRpc('o30O0e');
    let creditsEvent = this.getLatestRpc('nzlxg');
    let modelsEvent = this.getLatestRpc('yBhWQ');

    if (options.wait !== false) {
      const pending = [];
      if (!profileEvent) {
        pending.push(this.waitForRpc('o30O0e', timeoutMs).then((ev) => { profileEvent = ev; }).catch(() => null));
      }
      if (!creditsEvent) {
        pending.push(this.waitForRpc('nzlxg', timeoutMs).then((ev) => { creditsEvent = ev; }).catch(() => null));
      }
      if (!modelsEvent) {
        pending.push(this.waitForRpc('yBhWQ', timeoutMs).then((ev) => { modelsEvent = ev; }).catch(() => null));
      }
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    }

    const profile = normalizeProfilePayload(profileEvent?.payload);
    const creditsInfo = normalizeCreditsPayload(creditsEvent?.payload);
    const enabledModels = normalizeEnabledModelsPayload(modelsEvent?.payload);
    let credits = creditsInfo.credits;
    if (credits == null && options.fallbackToUi) {
      credits = await this.readCreditsFromUi(options);
    }

    return {
      email: profile.email,
      name: profile.name,
      tier: creditsInfo.tier ?? profile.tier,
      credits,
      enabledModels,
      raw: {
        profile: profileEvent?.payload ?? null,
        credits: creditsEvent?.payload ?? null,
        enabledModels: modelsEvent?.payload ?? null,
      },
    };
  }

  /**
   * Read account credits and tier from `nzlxg` via NetworkSniffer.
   * @param {object} [options={}]
   * @returns {Promise<{ credits: number | null, tier: string | null, raw: unknown }>}
   */
  async getCredits(options = {}) {
    const info = await this.getAccountInfo(options);
    return {
      credits: info.credits,
      tier: info.tier,
      raw: info.raw.credits,
    };
  }

  /**
   * Read enabled models from `yBhWQ` via NetworkSniffer.
   * @param {object} [options={}]
   * @returns {Promise<unknown[]>}
   */
  async getEnabledModels(options = {}) {
    let modelsEvent = this.getLatestRpc('yBhWQ');
    if (!modelsEvent && options.wait !== false) {
      modelsEvent = await this.waitForRpc('yBhWQ', options.timeoutMs ?? 15000).catch(() => null);
    }
    return normalizeEnabledModelsPayload(modelsEvent?.payload);
  }

  /**
   * List projects from `UpteDb` via NetworkSniffer.
   * @param {object} [options={}]
   * @param {boolean} [options.refresh=false] - Navigate to `/` to trigger `UpteDb`.
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<Array<{ projectId: string, title: string | null, updatedAt: unknown, createdAt: unknown, raw: unknown }>>}
   */
  async listProjects(options = {}) {
    const timeoutMs = options.timeoutMs ?? 15000;
    let projectsEvent = options.refresh ? null : this.getLatestRpc('UpteDb');

    if (options.refresh || (!projectsEvent && options.wait !== false && typeof this.page?.goto === 'function')) {
      const rpcPromise = this.waitForRpc('UpteDb', timeoutMs).catch(() => null);
      await this.open(options);
      projectsEvent = (await rpcPromise) ?? this.getLatestRpc('UpteDb');
    } else if (!projectsEvent && options.wait !== false) {
      projectsEvent = await this.waitForRpc('UpteDb', timeoutMs).catch(() => null);
    }

    return normalizeProjectsPayload(projectsEvent?.payload);
  }

  /**
   * Create a new Flow project via `dashboard.newProjectButton` and wait for
   * `jHPbke` RPC or `/project/:id` navigation.
   * @param {string} [title] - Optional project title to apply after creation.
   * @param {object} [options={}]
   * @returns {Promise<{ projectId: string | null, title: string | null, url: string, rpc: unknown }>}
   */
  async createProject(title = null, options = {}) {
    const timeoutMs = options.timeoutMs ?? 20000;
    if (typeof this.page?.goto === 'function' && !/\/$/.test(this.currentUrl().split('?')[0])) {
      await this.open(options);
    }
    await this.dismissModal({ escapeFallback: true }).catch(() => null);
    await this.#ensureProjectsTab(options);
    const createBtn = await this.ui('dashboard.newProjectButton', {}, options);
    const rpcPromise = this.waitForRpc('jHPbke', timeoutMs).catch(() => null);
    const urlPromise = typeof this.page?.waitForURL === 'function'
      ? this.page.waitForURL(/\/project\//, { timeout: timeoutMs }).catch(() => null)
      : Promise.resolve(null);

    await createBtn.click();

    const [rpcEvent] = await Promise.all([rpcPromise, urlPromise]);
    let projectId = null;

    if (rpcEvent?.payload) {
      const normalized = normalizeProjectRecord(rpcEvent.payload);
      projectId = normalized?.projectId
        ?? findFirstString(rpcEvent.payload, (s) => /^[a-zA-Z0-9_-]{8,}$/.test(s));
    }

    if (!projectId) {
      projectId = extractProjectIdFromUrl(this.currentUrl());
    }

    const createdUrl = this.currentUrl();
    if (title && projectId) {
      await this.renameProject(projectId, title, options);
    }

    return {
      projectId,
      title: title ?? null,
      url: createdUrl,
      rpc: rpcEvent?.payload ?? null,
    };
  }

  /**
   * Rename an existing project through SmartLocator controls.
   * @param {string} projectId
   * @param {string} newTitle
   * @param {object} [options={}]
   * @returns {Promise<{ projectId: string, title: string, updated: boolean }>}
   */
  async renameProject(projectId, newTitle, options = {}) {
    if (!projectId || typeof projectId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'renameProject requires a valid projectId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }
    if (!newTitle || typeof newTitle !== 'string' || !newTitle.trim()) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'renameProject requires a non-empty newTitle',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (typeof this.page?.goto === 'function' && !/\/$/.test(this.currentUrl().split('?')[0])) {
      await this.open(options);
    }
    await this.dismissModal({ escapeFallback: true }).catch(() => null);
    await this.#ensureProjectsTab(options);
    if (typeof this.page?.waitForSelector === 'function') {
      await this.page.waitForSelector(`flow-project-card:has(a[href*="${projectId}"])`, {
        timeout: options.timeoutMs ?? 15000,
      }).catch(() => null);
    }

    const trimmedTitle = newTitle.trim();
    const renameBtn = await this.ui('dashboard.renameProjectButton', { projectId }, {
      timeoutMs: options.timeoutMs ?? 15000,
      ...options,
    });
    if (typeof this.page?.waitForTimeout === 'function') {
      await this.page.waitForTimeout(300);
    }
    await renameBtn.click();
    if (typeof this.page?.waitForTimeout === 'function') {
      await this.page.waitForTimeout(300);
    }

    const titleInput = await this.ui('dashboard.projectTitleInput', { projectId }, options);
    await titleInput.fill(trimmedTitle);
    if (typeof titleInput.press === 'function') {
      await titleInput.press('Enter');
    }

    if (options.waitForRpc !== false) {
      await this.waitForRpc('UpteDb', options.timeoutMs ?? 3000).catch(() => null);
    }

    return {
      projectId,
      title: trimmedTitle,
      updated: true,
    };
  }

  /**
   * Delete a project through SmartLocator controls.
   * @param {string} projectId
   * @param {object} [options={}]
   * @returns {Promise<{ projectId: string, deleted: boolean }>}
   */
  async deleteProject(projectId, options = {}) {
    if (!projectId || typeof projectId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'deleteProject requires a valid projectId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (typeof this.page?.goto === 'function' && !/\/$/.test(this.currentUrl().split('?')[0])) {
      await this.open(options);
    }
    await this.dismissModal({ escapeFallback: true }).catch(() => null);
    await this.#ensureProjectsTab(options);
    if (typeof this.page?.waitForSelector === 'function') {
      await this.page.waitForSelector(`flow-project-card:has(a[href*="${projectId}"])`, {
        timeout: options.timeoutMs ?? 15000,
      }).catch(() => null);
    }

    const deleteBtn = await this.ui('dashboard.deleteProjectButton', { projectId }, {
      timeoutMs: options.timeoutMs ?? 15000,
      ...options,
    });
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional('dashboard.confirmDeleteButton', { projectId }, {
      timeoutMs: 3000,
      ...options,
    });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    if (options.waitForRpc !== false) {
      await this.waitForRpc('UpteDb', options.timeoutMs ?? 3000).catch(() => null);
    }

    return {
      projectId,
      deleted: true,
    };
  }
}
