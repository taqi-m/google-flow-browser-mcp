import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { SmartLocator } from '../browser/healer/smart-locator.js';
import { ProfilePool } from '../browser/profile-pool.js';
import { VoicesPage, SYSTEM_VOICE_PRESETS } from '../pom/VoicesPage.js';

export { SYSTEM_VOICE_PRESETS };

const SYSTEM_PRESET_LOOKUP = new Map(
  SYSTEM_VOICE_PRESETS.map((preset) => [preset.toLowerCase(), preset]),
);

const SYSTEM_PRESET_SET = new Set(SYSTEM_PRESET_LOOKUP.keys());
const VALID_VOICE_SOURCES = new Set(['all', 'system', 'custom']);
const VOICE_MENTION_RE = /@(referenceAudio_[A-Za-z0-9_-]+)/g;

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

  if (options.voicesPage) {
    return fn({
      email,
      voicesPage: options.voicesPage,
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
    voicesPage,
  });
}

/**
 * Check whether a voice ref/name refers to one of the 30 immutable system presets.
 * @param {string} ref
 * @returns {boolean}
 */
export function isSystemVoicePreset(ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    return false;
  }
  return SYSTEM_PRESET_SET.has(ref.trim().toLowerCase());
}

/**
 * Extract unique `@referenceAudio_*` refs from a prompt string.
 * @param {string} prompt
 * @returns {string[]}
 */
export function extractVoiceMentions(prompt) {
  if (typeof prompt !== 'string' || !prompt) {
    return [];
  }
  const refs = new Set();
  for (const match of prompt.matchAll(VOICE_MENTION_RE)) {
    refs.add(match[1]);
  }
  return [...refs];
}

/**
 * List voices (30 system presets + custom user voices), optionally filtered by `source`.
 * @param {string} email
 * @param {object} [params={}]
 * @param {'all' | 'system' | 'custom'} [params.source='all']
 * @param {object} [options={}]
 * @returns {Promise<Array<{ ref: string, name: string, source: 'system' | 'custom', preset: string | null, audioUrl: string | null }>>}
 */
export async function listVoices(email, params = {}, options = {}) {
  const mergedOptions = { ...params, ...options };
  const source = mergedOptions.source ?? 'all';

  if (!VALID_VOICE_SOURCES.has(source)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Invalid voice source "${source}"; expected "all", "system", or "custom"`,
      HTTP_STATUS.BAD_REQUEST,
      { source },
    );
  }

  const voices = await defaultRunWithProfile(
    email,
    (ctx) => ctx.voicesPage.list({ ...mergedOptions, source }),
    mergedOptions,
  );

  const normalized = (Array.isArray(voices) ? voices : []).map((voice) => {
    const ref = String(voice.ref ?? voice.name);
    const isSystem = voice.source === 'system' || isSystemVoicePreset(ref);
    return {
      ref,
      name: String(voice.name ?? ref),
      source: isSystem ? 'system' : 'custom',
      preset: voice.preset ?? (isSystem ? (SYSTEM_PRESET_LOOKUP.get(ref.toLowerCase()) ?? ref) : null),
      audioUrl: voice.audioUrl ?? null,
    };
  });

  if (source === 'all') {
    return normalized;
  }
  return normalized.filter((voice) => voice.source === source);
}

/**
 * Resolve a preset `.wav` URL or fresh signed user `audioUrl` for a voice ref.
 * @param {string} email
 * @param {string} ref
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string, source: 'system' | 'custom', audioUrl: string | null }>}
 */
export async function getVoice(email, ref, options = {}) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Voice ref is required',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const trimmedRef = ref.trim();
  const result = await defaultRunWithProfile(
    email,
    (ctx) => ctx.voicesPage.resolveAudioUrl(trimmedRef, options),
    options,
  );

  const resolvedRef = result?.ref ?? trimmedRef;
  return {
    ref: resolvedRef,
    source: result?.source ?? (isSystemVoicePreset(resolvedRef) ? 'system' : 'custom'),
    audioUrl: result?.audioUrl ?? null,
  };
}

/**
 * Create a custom voice from a validated system preset and optional instructions.
 * @param {string} email
 * @param {object} input
 * @param {string} input.name
 * @param {string} input.preset
 * @param {string | null} [input.instructions]
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string | null, name: string, preset: string, instructions: string | null, source: 'custom' }>}
 */
export async function createVoice(
  email,
  { name, preset, instructions = null } = {},
  options = {},
) {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Voice name is required',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const canonicalPreset = typeof preset === 'string'
    ? SYSTEM_PRESET_LOOKUP.get(preset.trim().toLowerCase()) ?? null
    : null;

  if (!canonicalPreset) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unknown voice preset "${preset}"`,
      HTTP_STATUS.BAD_REQUEST,
      { preset },
    );
  }

  const payload = {
    name: name.trim(),
    preset: canonicalPreset,
    instructions: instructions !== null && instructions !== undefined ? String(instructions) : null,
  };

  const created = await defaultRunWithProfile(
    email,
    (ctx) => ctx.voicesPage.create(payload, options),
    options,
  );

  return {
    ref: created?.ref ?? null,
    name: created?.name ?? payload.name,
    preset: created?.preset ?? payload.preset,
    instructions: created?.instructions ?? payload.instructions,
    source: 'custom',
  };
}

/**
 * Delete a custom voice. Rejects immutable system presets with `400 IMMUTABLE_PRESET`
 * before opening the browser UI.
 * @param {string} email
 * @param {string} ref
 * @param {object} [options={}]
 * @returns {Promise<{ ref: string, deleted: boolean }>}
 */
export async function deleteVoice(email, ref, options = {}) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'Voice ref is required',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const trimmedRef = ref.trim();
  if (isSystemVoicePreset(trimmedRef)) {
    throw new FlowApiError(
      'IMMUTABLE_PRESET',
      `System voice preset "${trimmedRef}" cannot be deleted`,
      HTTP_STATUS.BAD_REQUEST,
      { ref: trimmedRef },
    );
  }

  const result = await defaultRunWithProfile(
    email,
    (ctx) => ctx.voicesPage.delete(trimmedRef, options),
    options,
  );

  return {
    ref: result?.ref ?? trimmedRef,
    deleted: Boolean(result?.deleted ?? true),
  };
}

/**
 * Create a dependency-injected voices service instance.
 * @param {object} [deps={}]
 */
export function createVoicesService(deps = {}) {
  return {
    listVoices: (email, params = {}, options = {}) => listVoices(email, params, { ...deps, ...options }),
    getVoice: (email, ref, options = {}) => getVoice(email, ref, { ...deps, ...options }),
    createVoice: (email, input, options = {}) => createVoice(email, input, { ...deps, ...options }),
    deleteVoice: (email, ref, options = {}) => deleteVoice(email, ref, { ...deps, ...options }),
  };
}
