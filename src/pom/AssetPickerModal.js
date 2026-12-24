import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov']);

function extractReferenceFromPayload(payload) {
  if (!payload) {
    return null;
  }

  let referenceId = null;
  let url = null;

  const visit = (node) => {
    if (!node) {
      return;
    }
    if (typeof node === 'string') {
      if (!url && /^https?:\/\/(?:flow\.google\.com|lh3\.googleusercontent\.com)\/asb\//i.test(node)) {
        url = node;
      } else if (!referenceId && /^[a-zA-Z0-9_-]{12,}$/.test(node) && !node.startsWith('http')) {
        referenceId = node;
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (typeof node === 'object') {
      if (!referenceId) {
        const candidate = node.referenceId ?? node.mediaGenerationId ?? node.assetId ?? node.id;
        if (candidate) {
          referenceId = String(candidate);
        }
      }
      if (!url) {
        const candidateUrl = node.url ?? node.mediaUrl ?? node.signedUrl ?? node.fifeUrl;
        if (candidateUrl) {
          url = String(candidateUrl);
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
          visit(value);
        }
      }
    }
  };

  visit(payload);
  if (!referenceId && !url) {
    return null;
  }
  return {
    referenceId,
    mediaGenerationId: referenceId,
    url,
  };
}

function validateFileSizeIfPresent(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const isVideo = VIDEO_EXTENSIONS.has(ext);
  const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (stat.size > maxBytes) {
    throw new FlowApiError(
      'LIMIT_EXCEEDED',
      `Uploaded file exceeds maximum allowed size (${maxBytes} bytes)`,
      HTTP_STATUS.BAD_REQUEST,
      { filePath, size: stat.size, maxBytes },
    );
  }
}

/**
 * Component Object for the Google Flow asset picker modal:
 * file upload via Playwright `setInputFiles`, filtering uploads, and
 * picking `referenceId` / `mediaGenerationId` backed by `NetworkSniffer`.
 */
export class AssetPickerModal extends BasePage {
  /**
   * Open the asset picker modal via the composer attach button if needed.
   * @returns {Promise<void>}
   */
  async open() {
    const uploadBtn = await this.uiOptional('assetPicker.uploadButton');
    if (uploadBtn) {
      return;
    }
    const assetList = await this.uiOptional('assetPicker.assetList');
    if (assetList) {
      return;
    }
    const attachBtn = await this.ui('composer.attachButton');
    await attachBtn.click();
  }

  /**
   * Upload a local file (PNG/JPG/WebP/MP4) using Playwright `setInputFiles`
   * and resolve its `referenceId` / `mediaGenerationId` from `NetworkSniffer`.
   * @param {string} filePath
   * @param {object} [options={}]
   * @param {number} [options.timeoutMs=30000]
   * @param {string} [options.rpcId='as29s']
   * @returns {Promise<{ referenceId: string | null, mediaGenerationId: string | null, url: string | null, filePath: string }>}
   */
  async uploadFile(filePath, options = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'uploadFile requires a non-empty filePath',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    validateFileSizeIfPresent(filePath);

    const timeoutMs = options.timeoutMs ?? 30000;
    const rpcId = options.rpcId ?? 'as29s';

    const fileInput = await this.uiOptional('assetPicker.fileInput');
    if (fileInput && typeof fileInput.setInputFiles === 'function') {
      await fileInput.setInputFiles(filePath);
    } else if (typeof this.page.waitForEvent === 'function') {
      const uploadBtn = await this.ui('assetPicker.uploadButton');
      const [fileChooser] = await Promise.all([
        this.page.waitForEvent('filechooser', { timeout: timeoutMs }),
        uploadBtn.click(),
      ]);
      await fileChooser.setFiles(filePath);
    } else {
      const uploadBtn = await this.ui('assetPicker.uploadButton');
      if (typeof uploadBtn.setInputFiles === 'function') {
        await uploadBtn.setInputFiles(filePath);
      } else {
        throw new FlowApiError(
          'NOT_IMPLEMENTED',
          'Playwright file input or filechooser is unavailable',
          HTTP_STATUS.NOT_IMPLEMENTED,
        );
      }
    }

    const rpcEvent = await this.waitForRpc(rpcId, () => true, timeoutMs);
    const extracted = extractReferenceFromPayload(rpcEvent?.payload);

    return {
      referenceId: extracted?.referenceId ?? null,
      mediaGenerationId: extracted?.mediaGenerationId ?? null,
      url: extracted?.url ?? null,
      filePath,
    };
  }

  /**
   * Filter uploaded assets inside the asset picker modal by search query or type.
   * @param {string | { query?: string, type?: string }} filter
   * @returns {Promise<{ query: string | null, type: string | null }>}
   */
  async filterUploads(filter) {
    const query = typeof filter === 'string' ? filter : (filter?.query ?? null);
    const type = typeof filter === 'object' && filter ? (filter.type ?? null) : null;

    if (type) {
      let tab = await this.uiOptional('assetPicker.filterTab', { filter: type, type });
      if (!tab && typeof this.page?.getByRole === 'function') {
        const roleTab = this.page.getByRole('tab', { name: String(type) }).first();
        if (await roleTab.isVisible().catch(() => false)) {
          tab = roleTab;
        }
      }
      if (tab) {
        await tab.click();
      }
    }

    if (query !== null && query !== undefined) {
      let searchInput = await this.uiOptional('assetPicker.searchInput');
      if (!searchInput && typeof this.page?.getByRole === 'function') {
        const roleInput = this.page.getByRole('textbox', { name: 'Search assets' }).first();
        if (await roleInput.isVisible().catch(() => false)) {
          searchInput = roleInput;
        }
      }
      if (searchInput) {
        if (typeof searchInput.fill === 'function') {
          await searchInput.fill(String(query));
        } else if (typeof searchInput.type === 'function') {
          await searchInput.type(String(query));
        }
      }
    }

    return {
      query: query != null ? String(query) : null,
      type: type != null ? String(type) : null,
    };
  }

  /**
   * List uploaded assets captured by `NetworkSniffer` (`as29s`).
   * @returns {Array<{ referenceId: string | null, mediaGenerationId: string | null, url: string | null }>}
   */
  listUploads() {
    const history = this.getRpcHistory('as29s');
    const results = [];
    for (const event of history) {
      const payload = event?.payload;
      const entries = Array.isArray(payload)
        ? payload
        : (Array.isArray(payload?.items) ? payload.items : [payload]);
      for (const entry of entries) {
        const parsed = extractReferenceFromPayload(entry);
        if (parsed) {
          results.push(parsed);
        }
      }
    }
    return results;
  }

  /**
   * Pick an existing uploaded asset by `referenceId`, clicking its item in the modal
   * and returning its resolved `{ referenceId, mediaGenerationId, url }`.
   * @param {string} referenceId
   * @returns {Promise<{ referenceId: string, mediaGenerationId: string, url: string | null }>}
   */
  async pickReferenceId(referenceId) {
    if (!referenceId || typeof referenceId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'pickReferenceId requires a non-empty referenceId',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const id = referenceId.trim();
    const item = await this.ui('assetPicker.assetItem', { referenceId: id, id });
    await item.click();

    let confirmBtn = await this.uiOptional('assetPicker.confirmButton');
    if (!confirmBtn && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Add to prompt' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        confirmBtn = roleBtn;
      }
    }
    if (confirmBtn) {
      await confirmBtn.click();
    }

    const match = this.listUploads().find(
      (entry) => entry.referenceId === id || entry.mediaGenerationId === id,
    );

    return {
      referenceId: id,
      mediaGenerationId: match?.mediaGenerationId ?? id,
      url: match?.url ?? null,
    };
  }
}
