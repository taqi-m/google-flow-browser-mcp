import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const MIN_CHARACTER_IMAGES = 1;
export const MAX_CHARACTER_IMAGES = 2;

function normalizeCharacterRef(entry, index = 0) {
  if (!entry) {
    return null;
  }
  if (typeof entry === 'string') {
    return {
      ref: entry,
      name: entry,
      voiceRef: null,
      raw: entry,
    };
  }
  if (!Array.isArray(entry) && typeof entry === 'object') {
    const ref = entry.ref ?? entry.characterRef ?? entry.id ?? `character_${index + 1}`;
    return {
      ref: String(ref),
      name: entry.name ?? entry.title ?? String(ref),
      voiceRef: entry.voiceRef ?? entry.voiceId ?? null,
      description: entry.description ?? null,
      raw: entry,
    };
  }
  if (Array.isArray(entry)) {
    const ref = typeof entry[0] === 'string' ? entry[0] : `character_${index + 1}`;
    const name = typeof entry[1] === 'string' ? entry[1] : ref;
    const voiceRef = typeof entry[2] === 'string' ? entry[2] : null;
    return {
      ref,
      name,
      voiceRef,
      raw: entry,
    };
  }
  return null;
}

function normalizeCharactersPayload(payload) {
  if (!payload) {
    return [];
  }
  const candidates = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload.characters) ? payload.characters
      : (Array.isArray(payload.items) ? payload.items : []));

  const items = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const parsed = normalizeCharacterRef(candidates[i], i);
    if (parsed) {
      items.push(parsed);
    }
  }
  return items;
}

function collectUrlsFromNode(node, out = []) {
  if (typeof node === 'string') {
    if (/^https?:\/\//i.test(node)) {
      out.push(node);
    }
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectUrlsFromNode(item, out);
    }
    return out;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      collectUrlsFromNode(value, out);
    }
  }
  return out;
}

/**
 * Page Object for Google Flow Characters (`/characters`):
 * list characters, resolve fresh signed preview URLs, create (1-2 images + optional voice),
 * and delete characters without mutating attached voices.
 */
export class CharactersPage extends BasePage {
  /**
   * Navigate to the Characters view.
   * @param {object} [options={}]
   * @returns {Promise<string>}
   */
  async open(options = {}) {
    return this.navigate('/characters', options);
  }

  /**
   * List characters as `{ ref, name, voiceRef }[]` using sniffer-first reads.
   * @param {object} [options={}]
   * @param {boolean} [options.refresh=false]
   * @param {string} [options.rpcId='HTrJv']
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<Array<{ ref: string, name: string, voiceRef: string | null }>>}
   */
  async list(options = {}) {
    const rpcId = options.rpcId ?? 'HTrJv';

    if (options.refresh) {
      const waitPromise = this.waitForRpc(rpcId, () => true, options.timeoutMs ?? 15000).catch(() => null);
      await this.open(options);
      const event = await waitPromise;
      if (event?.payload) {
        return normalizeCharactersPayload(event.payload);
      }
    }

    const latest = this.getLatestRpc(rpcId);
    if (latest?.payload) {
      return normalizeCharactersPayload(latest.payload);
    }

    return [];
  }

  /**
   * Open a character detail view and resolve fresh signed preview image URLs
   * and optional attached voice audio URL.
   * @param {string} ref - Character ref (e.g. `character_1`).
   * @param {object} [options={}]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ ref: string, name: string | null, description: string | null, voiceRef: string | null, previewUrls: string[], audioUrl: string | null }>}
   */
  async getPreviews(ref, options = {}) {
    if (!ref || typeof ref !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Character ref is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const mediaIndex = this.sniffer.getMediaUrls().length;
    const card = await this.ui('characters.card', { ref }, { timeoutMs: options.timeoutMs });
    await card.click();

    const detailRpc = await this.waitForRpc(
      options.rpcId ?? 'HTrJv',
      () => true,
      options.timeoutMs ?? 5000,
    ).catch(() => this.getLatestRpc(options.rpcId ?? 'HTrJv'));

    const capturedMedia = this.sniffer.getMediaUrls().slice(mediaIndex);
    const payloadUrls = collectUrlsFromNode(detailRpc?.payload);
    const allUrls = [...new Set([...capturedMedia, ...payloadUrls])];

    const audioUrl = allUrls.find((u) => /\.(wav|mp3|ogg|m4a)(\?|$)/i.test(u)) ?? null;
    const previewUrls = allUrls.filter((u) => u !== audioUrl);

    const existing = normalizeCharactersPayload(detailRpc?.payload).find((c) => c.ref === ref) ?? null;

    return {
      ref,
      name: existing?.name ?? null,
      description: existing?.description ?? null,
      voiceRef: existing?.voiceRef ?? null,
      previewUrls,
      audioUrl,
    };
  }

  /**
   * Create a new character with 1-2 reference images and an optional voice.
   * @param {object} input
   * @param {string} input.name
   * @param {string[]} input.images - 1 to 2 image references or file paths.
   * @param {string} [input.voiceRef]
   * @param {string} [input.description]
   * @param {object} [options={}]
   * @returns {Promise<{ ref: string | null, name: string, voiceRef: string | null, description: string | null, images: string[] }>}
   */
  async create({ name, images, voiceRef = null, description = null } = {}, options = {}) {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Character name is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (!Array.isArray(images) || images.length < MIN_CHARACTER_IMAGES || images.length > MAX_CHARACTER_IMAGES) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Character requires between ${MIN_CHARACTER_IMAGES} and ${MAX_CHARACTER_IMAGES} images`,
        HTTP_STATUS.BAD_REQUEST,
        { min: MIN_CHARACTER_IMAGES, max: MAX_CHARACTER_IMAGES, received: Array.isArray(images) ? images.length : 0 },
      );
    }

    const createBtn = await this.ui('characters.createButton', {}, { timeoutMs: options.timeoutMs });
    await createBtn.click();

    const nameInput = await this.ui('characters.nameInput', {}, { timeoutMs: options.timeoutMs });
    await nameInput.fill(name.trim());

    if (description) {
      const descInput = await this.uiOptional('characters.descriptionInput');
      if (descInput) {
        await descInput.fill(String(description));
      }
    }

    for (let i = 0; i < images.length; i += 1) {
      const imageRef = images[i];
      const slot = await this.ui('characters.imageSlot', { index: i + 1, imageRef });
      await slot.click();

      const assetOption = await this.uiOptional('characters.imageOption', { imageRef });
      if (assetOption) {
        await assetOption.click();
      }
    }

    if (voiceRef) {
      const voiceSelect = await this.uiOptional('characters.voiceSelect');
      if (voiceSelect) {
        await voiceSelect.click();
      }
      const voiceOption = await this.ui('characters.voiceOption', { voiceRef });
      await voiceOption.click();
    }

    const saveBtn = await this.ui('characters.saveButton', {}, { timeoutMs: options.timeoutMs });
    await saveBtn.click();

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error creating character: ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    const listAfter = await this.list({ rpcId: options.rpcId });
    const created = listAfter.find((c) => c.name === name.trim()) ?? null;

    return {
      ref: created?.ref ?? null,
      name: name.trim(),
      voiceRef: voiceRef ?? null,
      description: description ?? null,
      images: [...images],
    };
  }

  /**
   * Delete a character by ref. Leaves any attached voice intact.
   * @param {string} ref
   * @param {object} [options={}]
   * @returns {Promise<{ ref: string, deleted: boolean }>}
   */
  async delete(ref, options = {}) {
    if (!ref || typeof ref !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Character ref is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const deleteBtn = await this.ui('characters.deleteButton', { ref }, { timeoutMs: options.timeoutMs });
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional('characters.confirmDeleteButton', { ref });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error deleting character "${ref}": ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    return {
      ref,
      deleted: true,
    };
  }
}
