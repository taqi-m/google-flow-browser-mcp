import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const IMAGE_UPSCALE_RESOLUTIONS = Object.freeze(['2K', '4K']);
export const VIDEO_UPSCALE_RESOLUTIONS = Object.freeze(['720p', '1080p', '4K']);

function normalizeResolution(resolution) {
  if (!resolution || typeof resolution !== 'string') {
    return null;
  }
  const trimmed = resolution.trim();
  if (/^2k$/i.test(trimmed)) {
    return '2K';
  }
  if (/^4k$/i.test(trimmed)) {
    return '4K';
  }
  if (/^720p$/i.test(trimmed)) {
    return '720p';
  }
  if (/^1080p$/i.test(trimmed)) {
    return '1080p';
  }
  return null;
}

function resolveExpectedMode(mediaType, resolution) {
  if (mediaType) {
    const normalized = String(mediaType).trim().toLowerCase();
    if (normalized === 'image') {
      return 'Image';
    }
    if (normalized === 'video') {
      return 'Video';
    }
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported mediaType "${mediaType}" for upscale; expected "image" or "video"`,
      HTTP_STATUS.BAD_REQUEST,
    );
  }
  if (resolution === '2K') {
    return 'Image';
  }
  if (resolution === '720p' || resolution === '1080p') {
    return 'Video';
  }
  return 'Video';
}

function validateResolutionForMode(expectedMode, resolution) {
  const allowed = expectedMode === 'Image' ? IMAGE_UPSCALE_RESOLUTIONS : VIDEO_UPSCALE_RESOLUTIONS;
  if (!allowed.includes(resolution)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Invalid upscale resolution "${resolution}" for ${expectedMode}; allowed: ${allowed.join(', ')}`,
      HTTP_STATUS.BAD_REQUEST,
      { mode: expectedMode, resolution, allowed },
    );
  }
}

/**
 * Component Object for the media card action menu:
 * Upscale (image 2K/4K, video 720p/1080p/4K), Extend, Edit V2V, Download, and Delete.
 */
export class MediaActionMenu extends BasePage {
  async #openMenu(mediaGenerationId, options = {}) {
    if (!mediaGenerationId || typeof mediaGenerationId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'mediaGenerationId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const trigger = await this.uiOptional('mediaMenu.triggerButton', { mediaGenerationId });
    if (trigger) {
      await trigger.click();
      return;
    }

    const card = await this.uiOptional('workspace.mediaCard', { mediaGenerationId });
    if (card) {
      if (typeof card.hover === 'function') {
        await card.hover();
      }
      const menuTrigger = await this.uiOptional('mediaMenu.triggerButton', { mediaGenerationId });
      if (menuTrigger) {
        await menuTrigger.click();
        return;
      }
    }

    if (typeof this.page?.locator === 'function') {
      const tiles = this.page.locator('flow-grid-tile-container');
      let count = await tiles.count().catch(() => 0);
      if (count === 0 && typeof tiles.first().waitFor === 'function') {
        await tiles.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
        count = await tiles.count().catch(() => 0);
      }
      if (count > 0) {
        let target = null;
        const byMediaId = tiles
          .filter({ has: this.page.locator(`img.image[data-media-id="${mediaGenerationId}"], [data-media-id="${mediaGenerationId}"]`) })
          .first();
        if (await byMediaId.count().catch(() => 0)) {
          target = byMediaId;
        }
        const asbMatch = typeof options.url === 'string' ? options.url.match(/\/asb\/([^=?&]+)/) : null;
        if (!target && asbMatch) {
          const byImg = tiles.filter({ has: this.page.locator(`img[src*="${asbMatch[1]}"]`) }).first();
          if (await byImg.count().catch(() => 0)) {
            target = byImg;
          }
        }
        if (!target && options.name) {
          const byName = tiles.filter({ hasText: options.name }).first();
          if (await byName.count().catch(() => 0)) {
            target = byName;
          }
        }
        if (target) {
          await target.click({ button: 'right' });
          await this.page?.waitForTimeout?.(250);
        }
      }
    }
  }

  async #assertNoErrorToast(action) {
    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error during ${action}: ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }
  }

  /**
   * Upscale an image (`2K` / `4K`) or video (`720p` / `1080p` / `4K`).
   * Enforces the pre-flight credit lock before clicking Upscale.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @param {'2K' | '4K' | '720p' | '1080p'} [options.resolution='4K']
   * @param {'image' | 'video' | 'Image' | 'Video'} [options.mediaType]
   * @param {string} [options.currentMode]
   * @param {string} [options.modelLabel]
   * @param {string} [options.ratio]
   * @param {boolean} [options.waitForRpc=false]
   * @param {number} [options.timeoutMs=30000]
   * @returns {Promise<{ mediaGenerationId: string, mode: string, resolution: string, rpcEvent: object | null }>}
   */
  async upscale(mediaGenerationId, options = {}) {
    const resolution = normalizeResolution(options.resolution ?? '4K');
    if (!resolution) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Unsupported upscale resolution "${options.resolution}"`,
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const expectedMode = resolveExpectedMode(options.mediaType, resolution);
    validateResolutionForMode(expectedMode, resolution);

    await this.assertMode(expectedMode, {
      currentMode: options.currentMode,
      modelLabel: options.modelLabel,
      ratio: options.ratio,
      timeoutMs: options.timeoutMs,
    });

    if (typeof this.page?.keyboard?.press === 'function') {
      const modeOpt = await this.uiOptional('settings.modeOption', { mode: expectedMode });
      if (modeOpt) {
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page?.waitForTimeout?.(200);
      }
    }

    await this.#openMenu(mediaGenerationId, options);

    const upscaleBtn = await this.ui('mediaMenu.upscaleButton', { mediaGenerationId });
    const resolutionLabel = (resolution === '2K' || resolution === '4K')
      ? `${resolution} Upscaled`
      : resolution;

    if (typeof upscaleBtn.hover === 'function') {
      await upscaleBtn.hover();
      await this.page?.waitForTimeout?.(200);
    } else {
      await upscaleBtn.click();
    }

    let resolutionOption = await this.uiOptional('mediaMenu.resolutionOption', {
      mediaGenerationId,
      resolution,
      resolutionLabel,
    });
    if (!resolutionOption && typeof upscaleBtn.hover === 'function') {
      await upscaleBtn.click();
      await this.page?.waitForTimeout?.(200);
      resolutionOption = await this.uiOptional('mediaMenu.resolutionOption', {
        mediaGenerationId,
        resolution,
        resolutionLabel,
      });
    }
    if (resolutionOption) {
      const ariaDisabled = typeof resolutionOption.getAttribute === 'function'
        ? await resolutionOption.getAttribute('aria-disabled').catch(() => null)
        : null;
      const isDisabled = ariaDisabled === 'true'
        || (typeof resolutionOption.isDisabled === 'function'
          ? await resolutionOption.isDisabled().catch(() => false)
          : false);
      if (isDisabled) {
        throw new FlowApiError(
          'LIMIT_EXCEEDED',
          `Upscale option "${resolutionLabel}" is disabled for this account or media item`,
          HTTP_STATUS.FORBIDDEN,
          { mediaGenerationId, resolution, resolutionLabel },
        );
      }
      await resolutionOption.click();
    }

    const confirmBtn = await this.uiOptional('mediaMenu.confirmButton', { mediaGenerationId });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    let rpcEvent = null;
    if (options.waitForRpc) {
      rpcEvent = await this.waitForWorkflowStatus(() => true, options.timeoutMs ?? 30000).catch(() => null);
    }

    await this.#assertNoErrorToast('upscale');

    return {
      mediaGenerationId,
      mode: expectedMode,
      resolution,
      rpcEvent,
    };
  }

  /**
   * Extend an existing video clip.
   * Enforces the pre-flight credit lock for `Video` mode before clicking Extend.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @param {string} [options.prompt]
   * @param {number} [options.durationSec]
   * @param {string} [options.currentMode]
   * @param {string} [options.modelLabel]
   * @param {string} [options.ratio]
   * @param {boolean} [options.waitForRpc=false]
   * @param {number} [options.timeoutMs=30000]
   * @returns {Promise<{ mediaGenerationId: string, mode: string, durationSec: number | null, rpcEvent: object | null }>}
   */
  async extend(mediaGenerationId, options = {}) {
    await this.assertMode('Video', {
      currentMode: options.currentMode,
      modelLabel: options.modelLabel,
      ratio: options.ratio,
      timeoutMs: options.timeoutMs,
    });

    await this.#openMenu(mediaGenerationId);

    const extendBtn = await this.ui('mediaMenu.extendButton', { mediaGenerationId });
    await extendBtn.click();

    if (options.durationSec != null) {
      const durationOption = await this.uiOptional('mediaMenu.extendDurationOption', {
        duration: String(options.durationSec),
      });
      if (durationOption) {
        await durationOption.click();
      }
    }

    if (options.prompt) {
      const promptInput = (await this.uiOptional('mediaMenu.extendPromptInput', { mediaGenerationId }))
        ?? (await this.uiOptional('composer.promptInput'));
      if (promptInput) {
        await promptInput.fill(String(options.prompt));
      }
    }

    const confirmBtn = (await this.uiOptional('mediaMenu.confirmButton', { mediaGenerationId }))
      ?? (await this.uiOptional('composer.submitButton'));
    if (confirmBtn) {
      await confirmBtn.click();
    }

    let rpcEvent = null;
    if (options.waitForRpc) {
      rpcEvent = await this.waitForWorkflowStatus(() => true, options.timeoutMs ?? 30000).catch(() => null);
    }

    await this.#assertNoErrorToast('extend');

    return {
      mediaGenerationId,
      mode: 'Video',
      durationSec: options.durationSec ?? null,
      rpcEvent,
    };
  }

  /**
   * Open a video card in Video-to-Video (V2V) edit mode.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @param {string} [options.prompt]
   * @param {boolean} [options.submit=false]
   * @param {string} [options.currentMode]
   * @param {string} [options.modelLabel]
   * @param {string} [options.ratio]
   * @returns {Promise<{ mediaGenerationId: string, opened: boolean, submitted: boolean }>}
   */
  async editV2V(mediaGenerationId, options = {}) {
    if (options.submit) {
      await this.assertMode('Video', {
        currentMode: options.currentMode,
        modelLabel: options.modelLabel,
        ratio: options.ratio,
        timeoutMs: options.timeoutMs,
      });
    }

    await this.#openMenu(mediaGenerationId);

    const editBtn = await this.ui('mediaMenu.editV2VButton', { mediaGenerationId });
    await editBtn.click();

    if (options.prompt) {
      const promptInput = (await this.uiOptional('mediaMenu.editPromptInput', { mediaGenerationId }))
        ?? (await this.uiOptional('composer.promptInput'));
      if (promptInput) {
        await promptInput.fill(String(options.prompt));
      }
    }

    let submitted = false;
    if (options.submit) {
      const submitBtn = (await this.uiOptional('mediaMenu.confirmButton', { mediaGenerationId }))
        ?? (await this.uiOptional('composer.submitButton'));
      if (submitBtn) {
        await submitBtn.click();
        submitted = true;
      }
    }

    await this.#assertNoErrorToast('editV2V');

    return {
      mediaGenerationId,
      opened: true,
      submitted,
    };
  }

  /**
   * Trigger a media download from the card action menu.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @param {string} [options.savePath]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ mediaGenerationId: string, suggestedFilename: string | null, savedPath: string | null }>}
   */
  async download(mediaGenerationId, options = {}) {
    await this.#openMenu(mediaGenerationId);

    const downloadBtn = await this.ui('mediaMenu.downloadButton', { mediaGenerationId });

    let downloadPromise = null;
    if (typeof this.page.waitForEvent === 'function' && options.waitForDownload !== false) {
      downloadPromise = this.page
        .waitForEvent('download', { timeout: options.timeoutMs ?? 15000 })
        .catch(() => null);
    }

    if (typeof downloadBtn.hover === 'function') {
      await downloadBtn.hover();
      await this.page?.waitForTimeout?.(200);
      const originalOpt = await this.uiOptional('mediaMenu.downloadOriginalOption', { mediaGenerationId });
      if (originalOpt) {
        await originalOpt.click();
      } else {
        await downloadBtn.click();
      }
    } else {
      await downloadBtn.click();
    }

    const download = downloadPromise ? await downloadPromise : null;
    let savedPath = null;
    let suggestedFilename = null;

    if (download) {
      suggestedFilename = typeof download.suggestedFilename === 'function'
        ? download.suggestedFilename()
        : null;
      if (options.savePath && typeof download.saveAs === 'function') {
        await download.saveAs(options.savePath);
        savedPath = options.savePath;
      }
    }

    await this.#assertNoErrorToast('download');

    return {
      mediaGenerationId,
      suggestedFilename,
      savedPath,
    };
  }

  /**
   * Delete a media card via the card action menu.
   * @param {string} mediaGenerationId
   * @param {object} [options={}]
   * @param {boolean} [options.waitForRpc=false]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ mediaGenerationId: string, deleted: boolean }>}
   */
  async delete(mediaGenerationId, options = {}) {
    await this.#openMenu(mediaGenerationId);

    const deleteBtn = await this.ui('mediaMenu.deleteButton', { mediaGenerationId });
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional('mediaMenu.confirmDeleteButton', { mediaGenerationId });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    if (options.waitForRpc) {
      await this.waitForMedia(() => true, options.timeoutMs ?? 15000).catch(() => null);
    }

    await this.#assertNoErrorToast('delete');

    return {
      mediaGenerationId,
      deleted: true,
    };
  }
}
