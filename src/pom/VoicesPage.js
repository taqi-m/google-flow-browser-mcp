import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const SYSTEM_VOICE_PRESETS = Object.freeze([
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Leda',
  'Orus',
  'Aoede',
  'Callirrhoe',
  'Autonoe',
  'Enceladus',
  'Iapetus',
  'Umbriel',
  'Algieba',
  'Despina',
  'Erinome',
  'Algenib',
  'Rasalgethi',
  'Laomedeia',
  'Achernar',
  'Alnilam',
  'Schedar',
  'Gacrux',
  'Pulcherrima',
  'Achird',
  'Zubenelgenubi',
  'Vindemiatrix',
  'Sadachbia',
  'Sadaltager',
  'Sulafat',
]);

const SYSTEM_PRESET_LOOKUP = new Map(
  SYSTEM_VOICE_PRESETS.map((name) => [name.toLowerCase(), name]),
);

function normalizeVoiceEntry(entry, index = 0) {
  if (!entry) {
    return null;
  }

  if (typeof entry === 'string') {
    const presetName = SYSTEM_PRESET_LOOKUP.get(entry.toLowerCase());
    if (presetName) {
      return {
        ref: presetName,
        name: presetName,
        source: 'system',
        preset: presetName,
        audioUrl: null,
        raw: entry,
      };
    }
    return {
      ref: entry,
      name: entry,
      source: 'custom',
      preset: null,
      audioUrl: null,
      raw: entry,
    };
  }

  if (!Array.isArray(entry) && typeof entry === 'object') {
    const ref = entry.ref ?? entry.voiceRef ?? entry.id ?? entry.name ?? `referenceAudio_${index + 1}`;
    const name = entry.name ?? entry.title ?? String(ref);
    const isSystem = entry.source === 'system'
      || entry.isSystem === true
      || SYSTEM_PRESET_LOOKUP.has(String(ref).toLowerCase())
      || SYSTEM_PRESET_LOOKUP.has(String(name).toLowerCase());

    return {
      ref: String(ref),
      name: String(name),
      source: isSystem ? 'system' : 'custom',
      preset: entry.preset ?? (isSystem ? String(name) : null),
      audioUrl: entry.audioUrl ?? entry.url ?? entry.sampleUrl ?? null,
      raw: entry,
    };
  }

  if (Array.isArray(entry)) {
    const ref = typeof entry[0] === 'string' ? entry[0] : `referenceAudio_${index + 1}`;
    const name = typeof entry[1] === 'string' ? entry[1] : ref;
    const audioUrl = entry.find((item) => typeof item === 'string' && /^https?:\/\//i.test(item)) ?? null;
    const isSystem = SYSTEM_PRESET_LOOKUP.has(ref.toLowerCase())
      || SYSTEM_PRESET_LOOKUP.has(name.toLowerCase());

    return {
      ref,
      name,
      source: isSystem ? 'system' : 'custom',
      preset: isSystem ? name : null,
      audioUrl,
      raw: entry,
    };
  }

  return null;
}

function extractVoicesFromPayload(payload) {
  if (!payload) {
    return [];
  }

  const candidates = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload.voices) ? payload.voices
      : (Array.isArray(payload.items) ? payload.items : []));

  const voices = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const parsed = normalizeVoiceEntry(candidates[i], i);
    if (parsed) {
      voices.push(parsed);
    }
  }
  return voices;
}

function mergeSystemAndCustomVoices(rpcVoices = []) {
  const byKey = new Map();

  for (const presetName of SYSTEM_VOICE_PRESETS) {
    byKey.set(presetName.toLowerCase(), {
      ref: presetName,
      name: presetName,
      source: 'system',
      preset: presetName,
      audioUrl: null,
    });
  }

  for (const voice of rpcVoices) {
    const key = (voice.ref || voice.name).toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, {
        ...existing,
        audioUrl: voice.audioUrl ?? existing.audioUrl,
      });
    } else {
      byKey.set(key, {
        ref: voice.ref,
        name: voice.name,
        source: voice.source,
        preset: voice.preset ?? null,
        audioUrl: voice.audioUrl ?? null,
      });
    }
  }

  return [...byKey.values()];
}

function findAudioUrlInPayload(node) {
  if (typeof node === 'string') {
    if (/^https?:\/\/.+\.(wav|mp3|ogg|m4a)(\?|$)/i.test(node) || /^https?:\/\/.+\/asb\//i.test(node)) {
      return node;
    }
    return null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findAudioUrlInPayload(item);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      const found = findAudioUrlInPayload(value);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Page Object for Google Flow Voices (`/voices`):
 * merges `Zzl0ze` system presets and custom user voices, resolves `.wav` / signed audio URLs,
 * creates custom voices, and protects immutable system presets from deletion.
 */
export class VoicesPage extends BasePage {
  /**
   * Navigate to the Voices view.
   * @param {object} [options={}]
   * @returns {Promise<string>}
   */
  async open(options = {}) {
    return this.navigate('/voices', options);
  }

  /**
   * List voices merging the 30 system presets with custom user voices from `Zzl0ze`.
   * @param {object} [options={}]
   * @param {'all' | 'system' | 'custom'} [options.source='all']
   * @param {boolean} [options.refresh=false]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<Array<{ ref: string, name: string, source: 'system' | 'custom', preset: string | null, audioUrl: string | null }>>}
   */
  async list(options = {}) {
    let rpcPayload = this.getLatestRpc('Zzl0ze')?.payload ?? null;

    if (options.refresh || !rpcPayload) {
      if (options.refresh) {
        const waitPromise = this.waitForRpc('Zzl0ze', () => true, options.timeoutMs ?? 15000).catch(() => null);
        await this.open(options);
        const event = await waitPromise;
        rpcPayload = event?.payload ?? rpcPayload;
      }
    }

    const rpcVoices = extractVoicesFromPayload(rpcPayload);
    const merged = mergeSystemAndCustomVoices(rpcVoices);
    const source = options.source ?? 'all';

    if (source === 'system') {
      return merged.filter((v) => v.source === 'system');
    }
    if (source === 'custom') {
      return merged.filter((v) => v.source === 'custom');
    }
    return merged;
  }

  /**
   * Resolve a `.wav` preset URL or fresh signed user `audioUrl` for a voice ref.
   * @param {string} ref
   * @param {object} [options={}]
   * @param {number} [options.timeoutMs=10000]
   * @returns {Promise<{ ref: string, source: 'system' | 'custom', audioUrl: string | null }>}
   */
  async resolveAudioUrl(ref, options = {}) {
    if (!ref || typeof ref !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Voice ref is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const voices = await this.list(options);
    const match = voices.find((v) => v.ref.toLowerCase() === ref.toLowerCase() || v.name.toLowerCase() === ref.toLowerCase());

    if (match?.audioUrl) {
      return {
        ref: match.ref,
        source: match.source,
        audioUrl: match.audioUrl,
      };
    }

    const mediaIndex = this.sniffer.getMediaUrls().length;
    const playBtn = (await this.uiOptional('voices.playButton', { ref }))
      ?? (await this.ui('voices.card', { ref }, { timeoutMs: options.timeoutMs }));
    await playBtn.click();

    const rpcEvent = await this.waitForRpc('Zzl0ze', () => true, options.timeoutMs ?? 5000).catch(() => null);
    const snifferUrls = this.sniffer.getMediaUrls().slice(mediaIndex);
    const audioUrl = snifferUrls.find((u) => /\.(wav|mp3|ogg|m4a)(\?|$)/i.test(u))
      ?? snifferUrls[0]
      ?? findAudioUrlInPayload(rpcEvent?.payload)
      ?? null;

    return {
      ref: match?.ref ?? ref,
      source: match?.source ?? (SYSTEM_PRESET_LOOKUP.has(ref.toLowerCase()) ? 'system' : 'custom'),
      audioUrl,
    };
  }

  /**
   * Create a custom voice based on a valid system preset and optional instructions.
   * @param {object} input
   * @param {string} input.name
   * @param {string} input.preset
   * @param {string} [input.instructions]
   * @param {object} [options={}]
   * @returns {Promise<{ ref: string | null, name: string, preset: string, instructions: string | null, source: 'custom' }>}
   */
  async create({ name, preset, instructions = null } = {}, options = {}) {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Voice name is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const canonicalPreset = preset ? SYSTEM_PRESET_LOOKUP.get(String(preset).trim().toLowerCase()) : null;
    if (!canonicalPreset) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Unknown voice preset "${preset}"`,
        HTTP_STATUS.BAD_REQUEST,
        { preset },
      );
    }

    const createBtn = await this.ui('voices.createButton', {}, { timeoutMs: options.timeoutMs });
    await createBtn.click();

    const nameInput = await this.ui('voices.nameInput', {}, { timeoutMs: options.timeoutMs });
    await nameInput.fill(name.trim());

    const presetOption = await this.ui('voices.presetOption', { preset: canonicalPreset }, { timeoutMs: options.timeoutMs });
    await presetOption.click();

    if (instructions) {
      const instructionsInput = await this.uiOptional('voices.instructionsInput');
      if (instructionsInput) {
        await instructionsInput.fill(String(instructions));
      }
    }

    const saveBtn = await this.ui('voices.saveButton', {}, { timeoutMs: options.timeoutMs });
    await saveBtn.click();

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error creating voice: ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    const listAfter = await this.list();
    const created = listAfter.find((v) => v.source === 'custom' && v.name === name.trim()) ?? null;

    return {
      ref: created?.ref ?? null,
      name: name.trim(),
      preset: canonicalPreset,
      instructions: instructions ?? null,
      source: 'custom',
    };
  }

  /**
   * Delete a custom voice. Rejects with `400 SYSTEM_VOICE_IMMUTABLE` for system presets.
   * @param {string} ref
   * @param {object} [options={}]
   * @returns {Promise<{ ref: string, deleted: boolean }>}
   */
  async delete(ref, options = {}) {
    if (!ref || typeof ref !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Voice ref is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (SYSTEM_PRESET_LOOKUP.has(ref.trim().toLowerCase())) {
      throw new FlowApiError(
        'SYSTEM_VOICE_IMMUTABLE',
        `System voice preset "${ref}" cannot be deleted`,
        HTTP_STATUS.BAD_REQUEST,
        { ref },
      );
    }

    const deleteBtn = await this.ui('voices.deleteButton', { ref }, { timeoutMs: options.timeoutMs });
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional('voices.confirmDeleteButton', { ref });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error deleting voice "${ref}": ${errToast.text}`,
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
