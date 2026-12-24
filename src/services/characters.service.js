import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { SmartLocator } from '../browser/healer/smart-locator.js';
import { ProfilePool } from '../browser/profile-pool.js';
import {
  CharactersPage,
  MIN_CHARACTER_IMAGES,
  MAX_CHARACTER_IMAGES,
} from '../pom/CharactersPage.js';
import { VoicesPage } from '../pom/VoicesPage.js';

export { MIN_CHARACTER_IMAGES, MAX_CHARACTER_IMAGES };

const CHARACTER_MENTION_RE = /@(character_[A-Za-z0-9_-]+)/g;

let defaultProfilePool = null;

function getDefaultProfilePool() {
  if (!defaultProfilePool) {
    defaultProfilePool = new ProfilePool();
  }
  return defaultProfilePool;
}

function resolveAccountEmail(email, options = {}) {
  if (typeof email === 'string' && email.trim()) {
    return email.trim();
  }
  const fallback = options.db?.accounts?.getDefault?.()?.email;
  if (fallback) {
    return fallback;
  }
  throw new FlowApiError(
    'VALIDATION_ERROR',
    'Account email is required',
    HTTP_STATUS.BAD_REQUEST,
  );
}

async function defaultRunWithProfile(email, fn, options = {}) {
  if (typeof options.runWithProfile === 'function') {
    return options.runWithProfile(email, fn, options);
  }

  if (options.charactersPage) {
    return fn({
      email,
      charactersPage: options.charactersPage,
      voicesPage: options.voicesPage ?? null,
    });
  }

  const accountEmail = resolveAccountEmail(email, options);
  const pool = options.profilePool ?? getDefaultProfilePool();
  let entry = pool.get(accountEmail);
  if (!entry) {
    entry = await pool.attach(accountEmail, options.attachOptions ?? {});
  }

  const sniffer = options.sniffer ?? entry.sniffer ?? new NetworkSniffer(entry.page);
  const smartLocator = options.smartLocator ?? entry.smartLocator ?? new SmartLocator({
    healer: options.healer,
  });

  const charactersPage = new CharactersPage({
    page: entry.page,
    smartLocator,
    sniffer,
    baseUrl: options.baseUrl,
    screenshotsDir: options.screenshotsDir,
    jobid: options.jobid ?? null,
  });

  const voicesPage = new VoicesPage({
    page: entry.page,
    smartLocator,
    sniffer,
    baseUrl: options.baseUrl,
    screenshotsDir: options.screenshotsDir,
    jobid: options.jobid ?? null,
  });

  return fn({
    email: accountEmail,
    entry,
    page: entry.page,
    sniffer,
    smartLocator,
    charactersPage,
    voicesPage,
  });
}

/**
 * Extract unique `@character_*` refs from a prompt string.
 * @param {string} prompt
 * @returns {string[]}
 */
export function extractCharacterMentions(prompt) {
  if (typeof prompt !== 'string' || !prompt) {
    return [];
  }
  const refs = new Set();
  for (const match of prompt.matchAll(CHARACTER_MENTION_RE)) {
    refs.add(match[1]);
  }
  return [...refs];
}

/**
 * List characters as a fast index (`{ ref, name, voiceRef }[]`) without resolving signed URLs.
 * @param {string} email
 * @param {object} [options={}]
 * @returns {Promise<Array<{ ref: string, name: string, voiceRef: string | null }>>}
 */
export async function listCharacters(email, options = {}) {
  const items = await defaultRunWithProfile(
    email,
    (ctx) => ctx.charactersPage.list(options),
    options,
  );

  return (Array.isArray(items) ? items : []).map((item) => ({
    ref: String(item.ref),
    name: String(item.name ?? item.ref),
    voiceRef: item.voiceRef ?? null,
  }));
}

/**
 * Get a single character with fresh signed image preview URLs and optional voice audio URL.
 * @param {string} email
 * @param {string} ref
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string, name: string | null, description: string | null, voiceRef: string | null, previewUrls: string[], audioUrl: string | null }>}
 */
export async function getCharacter(email, ref, options = {}) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Character ref is required',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const trimmedRef = ref.trim();

  return defaultRunWithProfile(
    email,
    async (ctx) => {
      const detail = await ctx.charactersPage.getPreviews(trimmedRef, options);
      let audioUrl = detail?.audioUrl ?? null;

      if (!audioUrl && detail?.voiceRef && ctx.voicesPage) {
        const resolvedVoice = await ctx.voicesPage.resolveAudioUrl(detail.voiceRef, options);
        audioUrl = resolvedVoice?.audioUrl ?? null;
      }

      return {
        ref: detail?.ref ?? trimmedRef,
        name: detail?.name ?? null,
        description: detail?.description ?? null,
        voiceRef: detail?.voiceRef ?? null,
        previewUrls: Array.isArray(detail?.previewUrls) ? [...detail.previewUrls] : [],
        audioUrl,
      };
    },
    options,
  );
}

/**
 * Create a character after validating 1-2 image references before opening the browser UI.
 * @param {string} email
 * @param {object} input
 * @param {string} input.name
 * @param {string[]} input.images
 * @param {string | null} [input.voiceRef]
 * @param {string | null} [input.description]
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string | null, name: string, voiceRef: string | null, description: string | null, images: string[] }>}
 */
export async function createCharacter(
  email,
  { name, images, voiceRef = null, description = null } = {},
  options = {},
) {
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
      `Character requires between ${MIN_CHARACTER_IMAGES} and ${MAX_CHARACTER_IMAGES} image refs`,
      HTTP_STATUS.BAD_REQUEST,
      {
        min: MIN_CHARACTER_IMAGES,
        max: MAX_CHARACTER_IMAGES,
        received: Array.isArray(images) ? images.length : 0,
      },
    );
  }

  const normalizedImages = images.map((img) => (typeof img === 'string' ? img.trim() : ''));
  if (normalizedImages.some((img) => !img)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Each character image ref must be a non-empty string',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const payload = {
    name: name.trim(),
    images: normalizedImages,
    voiceRef: voiceRef ? String(voiceRef).trim() : null,
    description: description !== null && description !== undefined ? String(description) : null,
  };

  const created = await defaultRunWithProfile(
    email,
    (ctx) => ctx.charactersPage.create(payload, options),
    options,
  );

  return {
    ref: created?.ref ?? null,
    name: created?.name ?? payload.name,
    voiceRef: created?.voiceRef ?? payload.voiceRef,
    description: created?.description ?? payload.description,
    images: Array.isArray(created?.images) ? [...created.images] : [...payload.images],
  };
}

/**
 * Delete a character by ref. Leaves any attached voice intact.
 * @param {string} email
 * @param {string} ref
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string, deleted: boolean }>}
 */
export async function deleteCharacter(email, ref, options = {}) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Character ref is required',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const trimmedRef = ref.trim();
  const result = await defaultRunWithProfile(
    email,
    (ctx) => ctx.charactersPage.delete(trimmedRef, options),
    options,
  );

  return {
    ref: result?.ref ?? trimmedRef,
    deleted: Boolean(result?.deleted ?? true),
  };
}

/**
 * Create a dependency-injected characters service instance.
 * @param {object} [deps={}]
 */
export function createCharactersService(deps = {}) {
  return {
    listCharacters: (email, options = {}) => listCharacters(email, { ...deps, ...options }),
    getCharacter: (email, ref, options = {}) => getCharacter(email, ref, { ...deps, ...options }),
    createCharacter: (email, input, options = {}) => createCharacter(email, input, { ...deps, ...options }),
    deleteCharacter: (email, ref, options = {}) => deleteCharacter(email, ref, { ...deps, ...options }),
  };
}
