import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const MAX_BULK_DELETE = 100;

function extractMediaItem(entry) {
  if (!entry) {
    return null;
  }

  if (typeof entry === 'string') {
    if (/^https?:\/\//i.test(entry)) {
      return {
        mediaGenerationId: null,
        url: entry,
        type: /\.(mp4|webm)(\?|$)/i.test(entry) ? 'video' : 'image',
        status: 'ready',
        prompt: null,
        raw: entry,
      };
    }
    return {
      mediaGenerationId: entry,
      url: null,
      type: null,
      status: null,
      prompt: null,
      raw: entry,
    };
  }

  if (!Array.isArray(entry) && typeof entry === 'object') {
    const mediaGenerationId = entry.mediaGenerationId ?? entry.generationId ?? entry.id ?? null;
    const url = entry.url ?? entry.mediaUrl ?? entry.fifeUrl ?? entry.signedUrl ?? null;
    if (!mediaGenerationId && !url) {
      return null;
    }
    return {
      mediaGenerationId: mediaGenerationId ? String(mediaGenerationId) : null,
      name: entry.name ?? entry.title ?? null,
      url: url ? String(url) : null,
      type: entry.type ?? entry.mediaType ?? (url && /\.(mp4|webm)(\?|$)/i.test(url) ? 'video' : 'image'),
      status: entry.status ?? 'ready',
      prompt: entry.prompt ?? null,
      width: entry.width ?? null,
      height: entry.height ?? null,
      createdAt: entry.createdAt ?? null,
      raw: entry,
    };
  }

  if (Array.isArray(entry)) {
    let mediaGenerationId = null;
    let url = null;
    let prompt = null;

    const visit = (node) => {
      if (typeof node === 'string') {
        if (!url && /^https?:\/\/(?:flow\.google\.com|lh3\.googleusercontent\.com)\/asb\//i.test(node)) {
          url = node;
        } else if (!mediaGenerationId && /^[a-zA-Z0-9_-]{12,}$/.test(node) && !node.startsWith('http')) {
          mediaGenerationId = node;
        } else if (!prompt && node.includes(' ') && node.length > 4) {
          prompt = node;
        }
      } else if (Array.isArray(node)) {
        for (const item of node) {
          visit(item);
        }
      } else if (node && typeof node === 'object') {
        if (!mediaGenerationId && (node.mediaGenerationId || node.generationId || node.id)) {
          mediaGenerationId = String(node.mediaGenerationId ?? node.generationId ?? node.id);
        }
        if (!url && (node.url || node.mediaUrl || node.fifeUrl)) {
          url = String(node.url ?? node.mediaUrl ?? node.fifeUrl);
        }
      }
    };

    visit(entry);
    if (!mediaGenerationId && !url) {
      return null;
    }
    return {
      mediaGenerationId,
      url,
      type: url && /\.(mp4|webm)(\?|$)/i.test(url) ? 'video' : 'image',
      status: 'ready',
      prompt,
      raw: entry,
    };
  }

  return null;
}

function collectMediaFromProjectData(payload) {
  const entries = payload?.[1]?.[0]?.[2];
  if (!Array.isArray(entries)) {
    return [];
  }

  const refNames = new Map();
  for (const entry of entries) {
    if (Array.isArray(entry) && Array.isArray(entry[15])) {
      const [refId, name] = entry[15];
      if (typeof refId === 'string' && typeof name === 'string') {
        refNames.set(refId, name);
      }
    }
  }

  const items = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || !Array.isArray(entry[19])) {
      continue;
    }
    const media = entry[19];
    const mediaGenerationId = typeof media[0] === 'string' ? media[0] : null;
    if (!mediaGenerationId) {
      continue;
    }
    const refId = typeof media[8] === 'string' ? media[8] : null;
    const prompt = typeof media[13] === 'string' ? media[13] : null;
    items.push({
      mediaGenerationId,
      name: (refId && refNames.get(refId)) ?? null,
      url: null,
      type: 'image',
      status: 'ready',
      prompt,
      raw: entry,
    });
  }
  return items;
}

function collectMediaFromPayload(payload) {
  if (!payload) {
    return [];
  }

  const candidates = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload.items) ? payload.items
      : (Array.isArray(payload.media) ? payload.media
        : (Array.isArray(payload.results) ? payload.results : [payload])));

  const items = [];
  for (const candidate of candidates) {
    const parsed = extractMediaItem(candidate);
    if (parsed) {
      items.push(parsed);
    }
  }
  return items;
}

/**
 * Page Object for the Google Flow project workspace (`/project/:id`), providing
 * direct route navigation, sniffer-backed media grid scanning, card lookup by
 * `mediaGenerationId`, and bulk deletion (up to 100 cards).
 */
export class WorkspacePage extends BasePage {
  /**
   * Navigate directly to a Flow project workspace by `/project/:id`.
   * @param {string} projectId
   * @param {object} [options={}]
   * @param {boolean} [options.waitForData=false] - Wait for `as29s` media RPC after navigation.
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ projectId: string, url: string }>}
   */
  async openProject(projectId, options = {}) {
    if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'openProject requires a non-empty projectId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const cleanId = projectId.trim();
    const timeoutMs = options.timeoutMs ?? 15000;
    const mediaPromise = options.waitForData
      ? Promise.race([
          this.waitForRpc('GN0Bre', timeoutMs).catch(() => null),
          this.waitForRpc('as29s', timeoutMs).catch(() => null),
        ])
      : null;

    const url = await this.navigate(`/project/${encodeURIComponent(cleanId)}`, options);

    if (mediaPromise) {
      await mediaPromise;
      if (this.page && typeof this.page.waitForSelector === 'function') {
        await this.page.waitForSelector('flow-grid-tile-container', { timeout: 5000 }).catch(() => null);
      }
    }

    return {
      projectId: cleanId,
      url,
    };
  }

  /**
   * Extract the current `projectId` from `/project/:id` in the page URL.
   * @returns {string | null}
   */
  getProjectIdFromUrl() {
    const match = this.currentUrl().match(/\/project\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  async #scanDomMediaGrid() {
    if (!this.page || typeof this.page.evaluate !== 'function') {
      return [];
    }

    try {
      return await this.page.evaluate(async () => {
        const tiles = new Map();
        const collect = () => {
          for (const tile of document.querySelectorAll('flow-grid-tile-container')) {
            const mediaEl = tile.querySelector('img.image[data-media-id], [data-media-id]');
            const mediaGenerationId = mediaEl?.getAttribute('data-media-id') ?? null;
            const name = tile.getAttribute('aria-label')?.trim() || null;
            const url = tile.querySelector('img.image, img, video')?.getAttribute('src') ?? null;
            const isVideo = Boolean(tile.querySelector('flow-video-tile, video'));
            const key = mediaGenerationId || url;
            if (!key) {
              continue;
            }
            const existing = tiles.get(key);
            tiles.set(key, {
              mediaGenerationId: mediaGenerationId ?? existing?.mediaGenerationId ?? null,
              name: name ?? existing?.name ?? null,
              url: url ?? existing?.url ?? null,
              type: isVideo ? 'video' : (existing?.type ?? 'image'),
              status: 'ready',
              prompt: null,
              raw: null,
            });
          }
        };

        collect();

        let scroller = document.querySelector('cdk-virtual-scroll-viewport');
        if (!scroller) {
          scroller = document.querySelector('flow-grid-tile-container')?.parentElement ?? null;
          while (scroller && scroller !== document.body) {
            const style = getComputedStyle(scroller);
            if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight) {
              break;
            }
            scroller = scroller.parentElement;
          }
        }

        if (scroller && scroller !== document.body && scroller.scrollHeight > scroller.clientHeight) {
          const step = Math.max(300, Math.floor(scroller.clientHeight * 0.8));
          for (let y = 0; y <= scroller.scrollHeight; y += step) {
            scroller.scrollTop = y;
            await new Promise((r) => setTimeout(r, 150));
            collect();
          }
          scroller.scrollTop = scroller.scrollHeight;
          await new Promise((r) => setTimeout(r, 150));
          collect();
          scroller.scrollTop = 0;
        }

        return [...tiles.values()];
      });
    } catch {
      return [];
    }
  }

  /**
   * Scan media items in the active workspace using NetworkSniffer (`as29s`, `bOKtO`,
   * `GN0Bre`) and virtualized DOM grid tiles (`flow-grid-tile-container`).
   * @param {object} [options={}]
   * @param {string} [options.type] - Optional filter ('image' | 'video').
   * @param {number} [options.limit] - Optional maximum number of items.
   * @param {boolean} [options.wait=false] - Wait for `as29s` if no media has been captured yet.
   * @param {number} [options.timeoutMs=10000]
   * @returns {Promise<Array<{ mediaGenerationId: string | null, name: string | null, url: string | null, type: string | null, status: string | null, prompt: string | null, raw: unknown }>>}
   */
  async scanMediaGrid(options = {}) {
    let mediaEvent = this.getLatestRpc('as29s');
    const resultsEvent = this.getLatestRpc('bOKtO');
    const projectEvent = this.getLatestRpc('GN0Bre');

    if (!mediaEvent && !resultsEvent && !projectEvent && options.wait) {
      mediaEvent = await Promise.race([
        this.waitForRpc('GN0Bre', options.timeoutMs ?? 10000).catch(() => null),
        this.waitForRpc('as29s', options.timeoutMs ?? 10000).catch(() => null),
      ]);
    }

    const byKey = new Map();
    const addItem = (item) => {
      if (!item) {
        return;
      }
      const key = item.mediaGenerationId || item.url;
      if (!key) {
        return;
      }
      const existing = byKey.get(key);
      if (existing) {
        byKey.set(key, {
          ...existing,
          ...item,
          name: item.name ?? existing.name ?? null,
          url: item.url ?? existing.url ?? null,
          prompt: item.prompt ?? existing.prompt ?? null,
          mediaGenerationId: item.mediaGenerationId ?? existing.mediaGenerationId ?? null,
        });
      } else {
        byKey.set(key, { name: null, ...item });
      }
    };

    for (const event of this.getRpcHistory('as29s')) {
      for (const item of collectMediaFromPayload(event.payload)) {
        addItem(item);
      }
    }

    for (const event of this.getRpcHistory('bOKtO')) {
      for (const item of collectMediaFromPayload(event.payload)) {
        addItem(item);
      }
    }

    for (const event of this.getRpcHistory('GN0Bre')) {
      for (const item of collectMediaFromProjectData(event.payload)) {
        addItem(item);
      }
    }

    if (options.dom !== false) {
      for (const item of await this.#scanDomMediaGrid()) {
        addItem(item);
      }
    }

    if (byKey.size === 0 && this.sniffer && typeof this.sniffer.getMediaUrls === 'function') {
      for (const url of this.sniffer.getMediaUrls()) {
        if (![...byKey.values()].some((item) => item.url === url)) {
          addItem(extractMediaItem(url));
        }
      }
    }

    let items = [...byKey.values()];

    if (options.type) {
      const targetType = String(options.type).toLowerCase();
      items = items.filter((item) => String(item.type || '').toLowerCase() === targetType);
    }

    if (Number.isInteger(options.limit) && options.limit > 0) {
      items = items.slice(0, options.limit);
    }

    return items;
  }

  /**
   * Look up sniffer metadata for a single `mediaGenerationId`.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @returns {Promise<object | null>}
   */
  async getMediaItem(mediaGenerationId, options = {}) {
    if (!mediaGenerationId || typeof mediaGenerationId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'getMediaItem requires a valid mediaGenerationId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const items = await this.scanMediaGrid(options);
    return items.find((item) => item.mediaGenerationId === mediaGenerationId) ?? null;
  }

  /**
   * Resolve the UI card Locator for a `mediaGenerationId` through SmartLocator.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @returns {Promise<import('playwright').Locator>}
   */
  async locateMediaCard(mediaGenerationId, options = {}) {
    if (!mediaGenerationId || typeof mediaGenerationId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'locateMediaCard requires a valid mediaGenerationId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    return this.ui('workspace.mediaCard', { mediaGenerationId }, options);
  }

  /**
   * Locate a media card by `mediaGenerationId` and pair it with sniffer metadata.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @returns {Promise<{ mediaGenerationId: string, locator: import('playwright').Locator, metadata: object | null }>}
   */
  async getMediaCardById(mediaGenerationId, options = {}) {
    const [locator, metadata] = await Promise.all([
      this.locateMediaCard(mediaGenerationId, options),
      this.getMediaItem(mediaGenerationId, options),
    ]);

    return {
      mediaGenerationId,
      locator,
      metadata,
    };
  }

  /**
   * Select up to 100 media cards by `mediaGenerationId` for bulk actions.
   * @param {string[]} mediaGenerationIds
   * @param {object} [options={}]
   * @returns {Promise<{ selected: string[], count: number }>}
   */
  async selectCards(mediaGenerationIds, options = {}) {
    if (!Array.isArray(mediaGenerationIds) || mediaGenerationIds.length === 0) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'selectCards requires a non-empty array of mediaGenerationIds',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (mediaGenerationIds.length > MAX_BULK_DELETE) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Cannot select more than ${MAX_BULK_DELETE} media cards at once`,
        HTTP_STATUS.BAD_REQUEST,
        { count: mediaGenerationIds.length, max: MAX_BULK_DELETE },
      );
    }

    const bulkToggle = await this.uiOptional('workspace.bulkSelectToggle', {}, options);
    if (bulkToggle) {
      await bulkToggle.click();
    }

    const selected = [];
    for (const mediaGenerationId of mediaGenerationIds) {
      if (!mediaGenerationId || typeof mediaGenerationId !== 'string') {
        throw new FlowApiError(
          'BAD_REQUEST',
          'Each mediaGenerationId in selectCards must be a non-empty string',
          HTTP_STATUS.BAD_REQUEST,
        );
      }

      const selectTarget = (await this.uiOptional('workspace.mediaCardSelect', { mediaGenerationId }, options))
        ?? (await this.locateMediaCard(mediaGenerationId, options));
      await selectTarget.click();
      selected.push(mediaGenerationId);
    }

    return {
      selected,
      count: selected.length,
    };
  }

  /**
   * Bulk delete up to 100 media cards by `mediaGenerationId` through SmartLocator controls.
   * @param {string[]} mediaGenerationIds
   * @param {object} [options={}]
   * @returns {Promise<{ deletedIds: string[], count: number }>}
   */
  async bulkDelete(mediaGenerationIds, options = {}) {
    if (!Array.isArray(mediaGenerationIds) || mediaGenerationIds.length === 0) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'bulkDelete requires a non-empty array of mediaGenerationIds',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (mediaGenerationIds.length > MAX_BULK_DELETE) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Bulk delete supports at most ${MAX_BULK_DELETE} cards per request`,
        HTTP_STATUS.BAD_REQUEST,
        { count: mediaGenerationIds.length, max: MAX_BULK_DELETE },
      );
    }

    const hasBulkSelectors = Boolean(
      this.smartLocator?.registry?.controls?.['workspace.mediaCardSelect']
      || this.smartLocator?.registry?.controls?.['workspace.mediaCard'],
    );

    if (!hasBulkSelectors && typeof this.page?.locator === 'function') {
      const tiles = this.page.locator('flow-grid-tile-container');
      let tileCount = await tiles.count().catch(() => 0);
      if (tileCount === 0 && typeof tiles.first().waitFor === 'function') {
        await tiles.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
        tileCount = await tiles.count().catch(() => 0);
      }

      const items = await this.scanMediaGrid({ wait: true, timeoutMs: 8000 });
      const deletedIds = [];

      for (const mediaGenerationId of mediaGenerationIds) {
        const meta = items.find((item) => item.mediaGenerationId === mediaGenerationId)
          ?? options.assetsById?.[mediaGenerationId]
          ?? null;
        const url = meta?.url ?? meta?.remote_url ?? null;
        const name = meta?.name ?? null;
        const asbMatch = typeof url === 'string' ? url.match(/\/asb\/([^=?&]+)/) : null;

        let target = null;
        const byMediaId = tiles
          .filter({ has: this.page.locator(`img.image[data-media-id="${mediaGenerationId}"], [data-media-id="${mediaGenerationId}"]`) })
          .first();
        if (await byMediaId.count().catch(() => 0)) {
          target = byMediaId;
        }
        if (!target && asbMatch) {
          const byImg = tiles.filter({ has: this.page.locator(`img[src*="${asbMatch[1]}"]`) }).first();
          if (await byImg.count().catch(() => 0)) {
            target = byImg;
          }
        }
        if (!target && name) {
          const byName = tiles.filter({ hasText: name }).first();
          if (await byName.count().catch(() => 0)) {
            target = byName;
          }
        }

        if (!target) {
          throw new FlowApiError(
            'NOT_FOUND',
            `Could not locate media tile for ${mediaGenerationId}`,
            HTTP_STATUS.NOT_FOUND,
            { mediaGenerationId },
          );
        }

        await target.click({ button: 'right' });
        await this.page.waitForTimeout(250);
        await this.page.getByRole('menuitem', { name: 'Move to trash' }).click();
        await this.page.waitForTimeout(300);
        deletedIds.push(mediaGenerationId);
      }

      if (options.waitForRpc !== false) {
        await this.waitForRpc('as29s', options.timeoutMs ?? 5000).catch(() => null);
      }

      return {
        deletedIds,
        count: deletedIds.length,
      };
    }

    const { selected } = await this.selectCards(mediaGenerationIds, options);

    const deleteBtn = await this.ui('workspace.bulkDeleteButton', { count: selected.length }, options);
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional(
      'workspace.confirmBulkDeleteButton',
      { count: selected.length },
      options,
    );
    if (confirmBtn) {
      await confirmBtn.click();
    }

    if (options.waitForRpc !== false) {
      await this.waitForRpc('as29s', options.timeoutMs ?? 5000).catch(() => null);
    }

    return {
      deletedIds: selected,
      count: selected.length,
    };
  }

  /**
   * Open the workspace `More options for the project` menu (`Rename`, `View trash`, `Delete`).
   * @param {string | null} [action=null] - Optional menuitem name to click.
   * @param {object} [options={}]
   * @returns {Promise<boolean>}
   */
  async openProjectMenu(action = null, options = {}) {
    let menuBtn = await this.uiOptional('workspace.projectMoreOptionsButton', {}, options);
    if (!menuBtn && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'More options for the project' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        menuBtn = roleBtn;
      }
    }
    if (!menuBtn) {
      return false;
    }

    await menuBtn.click();
    await this.page?.waitForTimeout?.(200);

    if (action && typeof this.page?.getByRole === 'function') {
      const item = this.page.getByRole('menuitem', { name: action }).first();
      await item.click();
    }
    return true;
  }

  /**
   * Open the workspace project trash view via `More options for the project` -> `View trash`.
   * @param {object} [options={}]
   * @returns {Promise<boolean>}
   */
  async viewTrash(options = {}) {
    return this.openProjectMenu('View trash', options);
  }

  /**
   * Download all media in the currently open project as a ZIP archive via
   * top-right `flow-more-options-menu` -> `Download project` -> `Download`.
   * @param {string} outputPath - Absolute path where the ZIP file should be saved.
   * @param {object} [options={}]
   * @returns {Promise<{ filePath: string, suggestedFilename: string | null, itemCount: number | null }>}
   */
  async downloadProject(outputPath, options = {}) {
    await this.page?.locator?.('flow-more-options-menu button')?.first?.().waitFor?.({
      state: 'visible',
      timeout: Number(options.readyTimeoutMs ?? 15_000),
    }).catch(() => {});

    const moreBtn = await this.ui('workspace.appMoreOptionsButton', {}, options);
    await moreBtn.click();
    await this.page?.waitForTimeout?.(200);

    const dlMenuItem = await this.ui('workspace.downloadProjectMenuItem', {}, options);
    const isDisabled = await dlMenuItem.isDisabled?.().catch(() => false)
      || (await dlMenuItem.getAttribute?.('aria-disabled').catch(() => null)) === 'true';
    if (isDisabled) {
      await this.page?.keyboard?.press?.('Escape').catch(() => {});
      throw new FlowApiError(
        'EMPTY_PROJECT',
        'Download project is disabled (project has no downloadable media)',
        HTTP_STATUS.CONFLICT,
      );
    }
    await dlMenuItem.click();
    await this.page?.waitForTimeout?.(200);

    const dialog = await this.uiOptional('workspace.downloadProjectDialog', {}, options);
    let itemCount = null;
    if (dialog) {
      const dialogText = await dialog.innerText().catch(() => '');
      const countMatch = dialogText.match(/(\d+)\s+items?\s+in\s+/i);
      if (countMatch) {
        itemCount = Number.parseInt(countMatch[1], 10);
      }
    }

    const confirmBtn = await this.ui('workspace.confirmDownloadProjectButton', {}, options);
    const timeout = Number(options.downloadTimeoutMs ?? options.timeoutMs ?? 60_000);
    const downloadPromise = this.page?.waitForEvent?.('download', { timeout }) ?? null;
    await confirmBtn.click();

    const download = downloadPromise ? await downloadPromise : null;
    if (!download) {
      throw new FlowApiError(
        'DOWNLOAD_FAILED',
        'Browser did not emit a download event after confirming Download project',
        HTTP_STATUS.BAD_GATEWAY,
      );
    }

    await download.saveAs(outputPath);
    return {
      filePath: outputPath,
      suggestedFilename: typeof download.suggestedFilename === 'function' ? download.suggestedFilename() : null,
      itemCount,
    };
  }

  /**
   * Open the workspace `Add media menu` (`Upload`, `New collection`, `Create character`, `New scene`).
   * @param {string | null} [action=null] - Optional menuitem name to click.
   * @param {object} [options={}]
   * @returns {Promise<boolean>}
   */
  async openAddMediaMenu(action = null, options = {}) {
    let addBtn = await this.uiOptional('workspace.addMediaMenuButton', {}, options);
    if (!addBtn && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Add media menu' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        addBtn = roleBtn;
      }
    }
    if (!addBtn) {
      return false;
    }

    await addBtn.click();
    await this.page?.waitForTimeout?.(200);

    if (action && typeof this.page?.getByRole === 'function') {
      const item = this.page.getByRole('menuitem', { name: action }).first();
      await item.click();
    }
    return true;
  }
}
