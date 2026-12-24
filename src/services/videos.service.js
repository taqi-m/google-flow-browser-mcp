import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { WorkspacePage } from '../pom/WorkspacePage.js';
import { ComposerBar } from '../pom/ComposerBar.js';
import { AgentSettingsDrawer } from '../pom/AgentSettingsDrawer.js';
import { AssetPickerModal } from '../pom/AssetPickerModal.js';
import { MediaActionMenu, VIDEO_UPSCALE_RESOLUTIONS } from '../pom/MediaActionMenu.js';
import { PACKAGE_ROOT } from '../config.js';

const DEFAULT_MEDIA_DIR = path.resolve(PACKAGE_ROOT, 'data', 'media');

export const VIDEO_MODEL_MAP = Object.freeze({
  'omni-flash-1.2': 'Omni Flash 1.2',
  'omni-flash': 'Omni Flash',
  'veo-3.1-quality': 'Veo 3.1 - Quality',
  'veo-3.1-fast': 'Veo 3.1 - Fast',
  'veo-3.1-lite': 'Veo 3.1 - Lite',
  'veo-3.1-lite-low-priority': 'Veo 3.1 - Lite Lower Priority',
});

const VIDEO_MODEL_ALIASES = Object.freeze({
  'omni-flash-1.2': 'omni-flash-1.2',
  'omni-1.2': 'omni-flash-1.2',
  'omni flash 1.2': 'omni-flash-1.2',
  'omni-flash': 'omni-flash',
  'omni flash': 'omni-flash',
  'veo-3.1-quality': 'veo-3.1-quality',
  'veo 3.1 - quality': 'veo-3.1-quality',
  'veo-3.1-fast': 'veo-3.1-fast',
  'veo 3.1 - fast': 'veo-3.1-fast',
  'veo-3.1-lite': 'veo-3.1-lite',
  'veo 3.1 - lite': 'veo-3.1-lite',
  'veo-3.1-lite-low-priority': 'veo-3.1-lite-low-priority',
  'veo 3.1 - lite lower priority': 'veo-3.1-lite-low-priority',
});

const OMNI_MODELS = new Set(['omni-flash-1.2', 'omni-flash']);
const VEO_MODELS = new Set([
  'veo-3.1-quality',
  'veo-3.1-fast',
  'veo-3.1-lite',
  'veo-3.1-lite-low-priority',
]);

export const VALID_VIDEO_RATIOS = Object.freeze(['16:9', '9:16']);
export const VALID_VIDEO_RESOLUTIONS = Object.freeze(['360p', '720p']);
export const MAX_VIDEO_REFS = 10;
export const MAX_VIDEO_VOICES = 5;

export function normalizeVideoModel(model, fallback = 'veo-3.1-fast') {
  if (model === undefined || model === null || model === '') {
    return { slug: fallback, label: VIDEO_MODEL_MAP[fallback] };
  }
  const key = String(model).trim().toLowerCase();
  const slug = VIDEO_MODEL_ALIASES[key];
  if (!slug) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported video model "${model}"`,
      HTTP_STATUS.BAD_REQUEST,
      { model, supported: Object.keys(VIDEO_MODEL_MAP) },
    );
  }
  return { slug, label: VIDEO_MODEL_MAP[slug] };
}

function normalizeVideoRatio(aspectRatio) {
  if (aspectRatio === undefined || aspectRatio === null || aspectRatio === '') {
    return '16:9';
  }
  const raw = String(aspectRatio).trim().toLowerCase();
  const mapped = raw === 'landscape' ? '16:9' : (raw === 'portrait' ? '9:16' : raw);
  if (!VALID_VIDEO_RATIOS.includes(mapped)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported video aspectRatio "${aspectRatio}". Expected "16:9", "9:16", "landscape", or "portrait"`,
      HTTP_STATUS.BAD_REQUEST,
      { aspectRatio, supported: VALID_VIDEO_RATIOS },
    );
  }
  return mapped;
}

function normalizeVideoResolution(resolution) {
  if (resolution === undefined || resolution === null || resolution === '') {
    return '720p';
  }
  const normalized = String(resolution).trim().toLowerCase();
  if (!VALID_VIDEO_RESOLUTIONS.includes(normalized)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported video resolution "${resolution}". Expected "360p" or "720p"`,
      HTTP_STATUS.BAD_REQUEST,
      { resolution, supported: VALID_VIDEO_RESOLUTIONS },
    );
  }
  return normalized;
}

function normalizeVideoUpscaleResolution(resolution) {
  if (resolution === undefined || resolution === null || resolution === '') {
    return '1080p';
  }
  const trimmed = String(resolution).trim().toLowerCase();
  const normalized = trimmed === '4k' ? '4K' : trimmed;
  if (!VIDEO_UPSCALE_RESOLUTIONS.includes(normalized)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported video upscale resolution "${resolution}". Expected: ${VIDEO_UPSCALE_RESOLUTIONS.join(', ')}`,
      HTTP_STATUS.BAD_REQUEST,
      { resolution, supported: VIDEO_UPSCALE_RESOLUTIONS },
    );
  }
  return normalized;
}

function collectIndexedSlots(params, prefix, max) {
  const slots = new Map();
  for (let i = 1; i <= max; i += 1) {
    const key = `${prefix}_${i}`;
    if (params[key] !== undefined && params[key] !== null && String(params[key]).trim() !== '') {
      slots.set(key, String(params[key]).trim());
    }
  }
  return slots;
}

function validateInlineVideoMentions(prompt, {
  referenceImageSlots,
  characterSlots,
  referenceAudioSlots,
  maxImages = MAX_VIDEO_REFS,
  maxCharacters = MAX_VIDEO_REFS,
  maxVoices = MAX_VIDEO_VOICES,
}) {
  if (/@referenceVideo_\d+/i.test(prompt)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      '@referenceVideo_* is not supported inline; pass referenceVideo_1 as a body field',
      HTTP_STATUS.BAD_REQUEST,
    );
  }

  const mentionRegex = /@(character|referenceImage|referenceAudio)_(\d+)\b/gi;
  for (const match of prompt.matchAll(mentionRegex)) {
    const rawKind = match[1];
    const kindLower = rawKind.toLowerCase();
    const index = Number(match[2]);

    if (kindLower === 'character') {
      const slotKey = `character_${index}`;
      if (index < 1 || index > maxCharacters || !characterSlots.has(slotKey)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `'${slotKey}' was not provided in the request body`,
          HTTP_STATUS.BAD_REQUEST,
          { slot: slotKey },
        );
      }
    } else if (kindLower === 'referenceimage') {
      const slotKey = `referenceImage_${index}`;
      if (index < 1 || index > maxImages || !referenceImageSlots.has(slotKey)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `'${slotKey}' was not provided in the request body`,
          HTTP_STATUS.BAD_REQUEST,
          { slot: slotKey },
        );
      }
    } else if (kindLower === 'referenceaudio') {
      const slotKey = `referenceAudio_${index}`;
      if (index < 1 || index > maxVoices || !referenceAudioSlots.has(slotKey)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `'${slotKey}' was not provided in the request body`,
          HTTP_STATUS.BAD_REQUEST,
          { slot: slotKey },
        );
      }
    }
  }
}

function validateVideoDuration(duration, modelSlug, hasStartAndEnd) {
  const parsed = duration === undefined ? 8 : Number(duration);
  if (!Number.isInteger(parsed)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Invalid duration "${duration}". Expected a whole number of seconds`,
      HTTP_STATUS.BAD_REQUEST,
      { duration },
    );
  }

  if (modelSlug === 'omni-flash-1.2') {
    const maxSec = hasStartAndEnd ? 10 : 15;
    if (parsed < 3 || parsed > maxSec) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid duration ${parsed}s for omni-flash-1.2 (allowed: 3-${maxSec}s)`,
        HTTP_STATUS.BAD_REQUEST,
        { duration: parsed, model: modelSlug },
      );
    }
    return parsed;
  }

  if (modelSlug === 'omni-flash') {
    if (![4, 6, 8, 10].includes(parsed)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid duration ${parsed}s for omni-flash (allowed: 4, 6, 8, 10)`,
        HTTP_STATUS.BAD_REQUEST,
        { duration: parsed, model: modelSlug },
      );
    }
    return parsed;
  }

  if (![4, 6, 8].includes(parsed)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Invalid duration ${parsed}s for ${modelSlug} (allowed: 4, 6, 8)`,
      HTTP_STATUS.BAD_REQUEST,
      { duration: parsed, model: modelSlug },
    );
  }
  return parsed;
}

function resolveAccount(db, email, referenceIds = [], config = {}) {
  if (email) {
    const account = db?.accounts?.get?.(email);
    if (db?.accounts && !account) {
      throw new FlowApiError(
        'ACCOUNT_NOT_FOUND',
        `Google Flow account ${email} not found`,
        HTTP_STATUS.NOT_FOUND,
        { email },
      );
    }
    return account ?? { email, tier: null };
  }

  for (const refId of referenceIds) {
    const asset = db?.assets?.get?.(refId);
    if (asset?.email) {
      const account = db?.accounts?.get?.(asset.email);
      return account ?? { email: asset.email, tier: null };
    }
  }

  const defaultAccount = db?.accounts?.getDefault?.();
  if (defaultAccount) {
    return defaultAccount;
  }

  if (config?.expectedAccount) {
    return { email: config.expectedAccount, tier: null };
  }

  throw new FlowApiError(
    'ACCOUNT_NOT_FOUND',
    'No Google Flow account configured',
    HTTP_STATUS.NOT_FOUND,
  );
}

function buildPomSet(context, deps) {
  if (typeof deps.pomFactory === 'function') {
    return deps.pomFactory(context);
  }
  const baseOpts = {
    page: context.page,
    smartLocator: deps.smartLocator,
    sniffer: context.sniffer ?? deps.sniffer,
    baseUrl: deps.config?.flowUrl,
    screenshotsDir: deps.config?.screenshotsDir,
    jobid: context.jobid,
  };
  return {
    workspace: new WorkspacePage(baseOpts),
    composer: new ComposerBar(baseOpts),
    settings: new AgentSettingsDrawer(baseOpts),
    assetPicker: new AssetPickerModal(baseOpts),
    mediaMenu: new MediaActionMenu(baseOpts),
  };
}

function sanitizeFileId(value) {
  return String(value ?? 'media').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

async function cacheVideoMedia(items, { email, projectId, mediaDir, db, fetchImpl = fetch }) {
  const targetDir = path.resolve(mediaDir || DEFAULT_MEDIA_DIR);
  fs.mkdirSync(targetDir, { recursive: true });

  const cached = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const mediaId = item.mediaGenerationId ?? `vid_${Date.now()}_${i}`;
    const safeId = sanitizeFileId(mediaId);
    let localPath = null;

    if (item.url && typeof fetchImpl === 'function') {
      try {
        const res = await fetchImpl(item.url);
        if (res?.ok && typeof res.arrayBuffer === 'function') {
          const buf = Buffer.from(await res.arrayBuffer());
          localPath = path.join(targetDir, `${safeId}.mp4`);
          fs.writeFileSync(localPath, buf);
        }
      } catch {
        // Fallback to metadata cache below when remote URL is unreachable
      }
    }

    if (!localPath) {
      localPath = path.join(targetDir, `${safeId}.json`);
      fs.writeFileSync(localPath, JSON.stringify({ ...item, mediaGenerationId: mediaId }, null, 2));
    }

    db?.assets?.upsert?.({
      media_id: mediaId,
      email,
      project_id: projectId ?? null,
      media_type: 'video',
      is_upload: 0,
      local_path: localPath,
      remote_url: item.url ?? null,
    });

    cached.push({
      ...item,
      mediaGenerationId: mediaId,
      localPath,
    });
  }
  return cached;
}

/**
 * Excluded endpoint stub: video concatenation is not included in the local build.
 */
export function concatenateVideos() {
  throw new FlowApiError(
    'NOT_IMPLEMENTED',
    'Endpoint excluded in local build',
    HTTP_STATUS.NOT_IMPLEMENTED,
  );
}

/**
 * Excluded endpoint stub: GIF conversion is not included in the local build.
 */
export function gifVideo() {
  throw new FlowApiError(
    'NOT_IMPLEMENTED',
    'Endpoint excluded in local build',
    HTTP_STATUS.NOT_IMPLEMENTED,
  );
}

/**
 * Create the videos domain service bound to shared runtime dependencies.
 */
export function createVideosService(deps = {}) {
  const { db, jobQueue, profilePool, config = {} } = deps;
  const mediaDir = deps.mediaDir ?? config.mediaDir ?? DEFAULT_MEDIA_DIR;

  /**
   * Validate and enqueue a video generation job (T2V, I2V, R2V, or Omni V2V),
   * returning 201 + jobid immediately.
   */
  async function generateVideo(params = {}) {
    if (!params.prompt || typeof params.prompt !== 'string' || !params.prompt.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter prompt is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const prompt = params.prompt.trim();
    const { slug: modelSlug, label: modelLabel } = normalizeVideoModel(params.model, 'veo-3.1-fast');
    const aspectRatio = normalizeVideoRatio(params.aspectRatio ?? params.ratio);
    const resolution = normalizeVideoResolution(params.resolution);

    if (resolution === '360p' && !OMNI_MODELS.has(modelSlug)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `360p resolution is only supported on Omni models (got ${modelSlug})`,
        HTTP_STATUS.BAD_REQUEST,
        { model: modelSlug, resolution },
      );
    }

    const count = params.count === undefined ? 1 : Number(params.count);
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid count "${params.count}". Expected an integer between 1 and 4`,
        HTTP_STATUS.BAD_REQUEST,
        { count: params.count },
      );
    }

    const startImage = params.startImage ? String(params.startImage).trim() : null;
    const endImage = params.endImage ? String(params.endImage).trim() : null;
    if (endImage && !startImage) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'endImage requires startImage',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const referenceVideo = params.referenceVideo_1 ? String(params.referenceVideo_1).trim() : null;
    if (referenceVideo && !OMNI_MODELS.has(modelSlug)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `V2V (referenceVideo_1) is only supported on Omni models (got ${modelSlug})`,
        HTTP_STATUS.BAD_REQUEST,
        { model: modelSlug },
      );
    }

    if (referenceVideo && (startImage || endImage)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'referenceVideo_1 cannot be combined with startImage or endImage',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    let startFrameIndex = null;
    let endFrameIndex = null;
    if (referenceVideo) {
      if (params.duration !== undefined) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          'duration is not accepted for V2V edits (use startFrameIndex_1 / endFrameIndex_1)',
          HTTP_STATUS.BAD_REQUEST,
        );
      }
      const maxFrame = modelSlug === 'omni-flash-1.2' ? 360 : 240;
      startFrameIndex = params.startFrameIndex_1 === undefined ? 0 : Number(params.startFrameIndex_1);
      if (!Number.isInteger(startFrameIndex) || startFrameIndex < 0 || startFrameIndex >= maxFrame) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `startFrameIndex_1 must be an integer in 0..${maxFrame - 1}`,
          HTTP_STATUS.BAD_REQUEST,
          { startFrameIndex_1: params.startFrameIndex_1 },
        );
      }
      if (params.endFrameIndex_1 !== undefined) {
        endFrameIndex = Number(params.endFrameIndex_1);
        if (!Number.isInteger(endFrameIndex) || endFrameIndex <= startFrameIndex || endFrameIndex > maxFrame) {
          throw new FlowApiError(
            'VALIDATION_ERROR',
            `endFrameIndex_1 must be an integer in ${startFrameIndex + 1}..${maxFrame}`,
            HTTP_STATUS.BAD_REQUEST,
            { endFrameIndex_1: params.endFrameIndex_1 },
          );
        }
      }
    }

    const duration = referenceVideo
      ? null
      : validateVideoDuration(params.duration, modelSlug, Boolean(startImage && endImage));

    const referenceImageSlots = collectIndexedSlots(params, 'referenceImage', MAX_VIDEO_REFS);
    if (Array.isArray(params.references)) {
      params.references.forEach((ref, idx) => {
        const key = `referenceImage_${idx + 1}`;
        if (!referenceImageSlots.has(key) && ref) {
          referenceImageSlots.set(key, String(ref).trim());
        }
      });
    }

    const characterSlots = collectIndexedSlots(params, 'character', MAX_VIDEO_REFS);
    if (Array.isArray(params.characters)) {
      params.characters.forEach((ch, idx) => {
        const key = `character_${idx + 1}`;
        if (!characterSlots.has(key) && ch) {
          characterSlots.set(key, String(ch).trim());
        }
      });
    }

    const referenceAudioSlots = collectIndexedSlots(params, 'referenceAudio', MAX_VIDEO_VOICES);
    if (Array.isArray(params.voices)) {
      params.voices.forEach((voice, idx) => {
        const key = `referenceAudio_${idx + 1}`;
        if (!referenceAudioSlots.has(key) && voice) {
          referenceAudioSlots.set(key, String(voice).trim());
        }
      });
    }

    if ((startImage || endImage) && (referenceImageSlots.size > 0 || characterSlots.size > 0)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'referenceImage_* and character_* cannot be combined with startImage or endImage',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (OMNI_MODELS.has(modelSlug) && startImage && endImage && referenceAudioSlots.size > 0) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'referenceAudio_* cannot be combined with startImage + endImage on Omni models',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const totalImageRefs = referenceImageSlots.size + characterSlots.size;
    if (modelSlug === 'veo-3.1-quality' && totalImageRefs > 0) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'veo-3.1-quality does not support referenceImage_* or character_*',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const maxImageRefs = modelSlug === 'omni-flash-1.2' ? 10 : (modelSlug === 'omni-flash' ? 7 : 3);
    if (totalImageRefs > maxImageRefs) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Too many image/character references (${totalImageRefs}); maximum for ${modelSlug} is ${maxImageRefs}`,
        HTTP_STATUS.BAD_REQUEST,
        { count: totalImageRefs, max: maxImageRefs, model: modelSlug },
      );
    }

    if (VEO_MODELS.has(modelSlug) && characterSlots.size > 0 && duration !== 8) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Characters on ${modelSlug} are only supported with duration=8`,
        HTTP_STATUS.BAD_REQUEST,
        { model: modelSlug, duration },
      );
    }

    validateInlineVideoMentions(prompt, {
      referenceImageSlots,
      characterSlots,
      referenceAudioSlots,
    });

    const allRefIds = [
      startImage,
      endImage,
      referenceVideo,
      ...referenceImageSlots.values(),
      ...characterSlots.values(),
    ].filter(Boolean);
    const account = resolveAccount(db, params.email, allRefIds, config);

    if (!jobQueue) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobQueue is not initialized',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const { jobid, status } = jobQueue.enqueue(
      account.email,
      {
        endpoint: 'POST /videos',
        request: {
          prompt,
          model: modelSlug,
          aspectRatio,
          ...(duration !== null ? { duration } : {}),
          resolution,
          count,
          ...(startImage ? { startImage } : {}),
          ...(endImage ? { endImage } : {}),
          ...(referenceVideo ? { referenceVideo_1: referenceVideo } : {}),
          ...(startFrameIndex !== null ? { startFrameIndex_1: startFrameIndex } : {}),
          ...(endFrameIndex !== null ? { endFrameIndex_1: endFrameIndex } : {}),
          references: [...referenceImageSlots.values()],
          characters: [...characterSlots.values()],
          voices: [...referenceAudioSlots.values()],
          ...(params.replyRef ? { replyRef: params.replyRef } : {}),
        },
        reply_url: params.replyUrl ?? null,
      },
      async ({ jobid: activeJobId, email }) => {
        if (!profilePool) {
          throw new FlowApiError(
            'INTERNAL_ERROR',
            'ProfilePool is not initialized',
            HTTP_STATUS.INTERNAL_ERROR,
          );
        }

        const profile = await profilePool.attach(email);
        const poms = buildPomSet({ ...profile, jobid: activeJobId }, deps);

        if (params.projectId) {
          await poms.workspace.openProject(params.projectId, { waitForData: false });
        }

        if (referenceVideo) {
          await poms.settings.setMode('Video');
          await poms.settings.setModel(modelLabel);
          await poms.mediaMenu.editV2V(referenceVideo, {
            prompt,
            submit: true,
            currentMode: 'Video',
            modelLabel,
            ratio: aspectRatio,
          });
        } else {
          await poms.settings.setMode('Video');
          await poms.settings.setModel(modelLabel);
          await poms.settings.setRatio(aspectRatio);
          await poms.settings.setDuration(duration);
          await poms.settings.setCount(count);

          if (startImage) {
            await poms.composer.attachAsset(startImage);
          }
          if (endImage) {
            await poms.composer.attachAsset(endImage);
          }
          for (const charId of characterSlots.values()) {
            await poms.composer.attachCharacter(charId);
          }
          for (const voiceId of referenceAudioSlots.values()) {
            await poms.composer.attachVoice(voiceId);
          }
          for (const refId of referenceImageSlots.values()) {
            await poms.composer.attachAsset(refId);
          }

          await poms.composer.submitPrompt(prompt, {
            mode: 'Video',
            modelLabel,
            ratio: aspectRatio,
            waitForWorkflow: true,
          });
        }

        const scanned = await poms.workspace.scanMediaGrid({
          type: 'video',
          limit: count,
          wait: true,
        });

        const projectId = params.projectId ?? poms.workspace.getProjectIdFromUrl?.() ?? null;
        const media = await cacheVideoMedia(scanned, {
          email,
          projectId,
          mediaDir,
          db,
          fetchImpl: deps.fetchImpl,
        });

        return {
          jobId: activeJobId,
          media,
        };
      },
    );

    return {
      statusCode: 201,
      body: {
        jobid,
        status,
        type: 'video',
        email: account.email,
        model: modelSlug,
        aspectRatio,
        ...(duration !== null ? { duration } : {}),
        resolution,
        count,
        ...(params.replyRef ? { replyRef: params.replyRef } : {}),
      },
    };
  }

  /**
   * Validate and enqueue a video extension job (3-10s using omni-flash-1.2).
   */
  async function extendVideo(params = {}) {
    const mediaGenerationId = params.mediaGenerationId ? String(params.mediaGenerationId).trim() : '';
    if (!mediaGenerationId) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter mediaGenerationId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (!params.prompt || typeof params.prompt !== 'string' || !params.prompt.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter prompt is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const prompt = params.prompt.trim();
    const { slug: modelSlug, label: modelLabel } = normalizeVideoModel(params.model, 'omni-flash-1.2');
    if (modelSlug !== 'omni-flash-1.2') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Video extension only supports omni-flash-1.2 (got ${modelSlug})`,
        HTTP_STATUS.BAD_REQUEST,
        { model: modelSlug },
      );
    }

    const duration = params.duration === undefined ? 8 : Number(params.duration);
    if (!Number.isInteger(duration) || duration < 3 || duration > 10) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid extend duration "${params.duration}". Expected a whole number between 3 and 10`,
        HTTP_STATUS.BAD_REQUEST,
        { duration: params.duration },
      );
    }

    const resolution = params.resolution === undefined ? null : normalizeVideoResolution(params.resolution);
    const count = params.count === undefined ? 1 : Number(params.count);
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid count "${params.count}". Expected an integer between 1 and 4`,
        HTTP_STATUS.BAD_REQUEST,
        { count: params.count },
      );
    }

    const referenceImageSlots = collectIndexedSlots(params, 'referenceImage', 3);
    const characterSlots = collectIndexedSlots(params, 'character', 3);
    const referenceAudioSlots = collectIndexedSlots(params, 'referenceAudio', 3);

    validateInlineVideoMentions(prompt, {
      referenceImageSlots,
      characterSlots,
      referenceAudioSlots,
      maxImages: 3,
      maxCharacters: 3,
      maxVoices: 3,
    });

    const account = resolveAccount(db, params.email, [mediaGenerationId], config);

    if (!jobQueue) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobQueue is not initialized',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const { jobid, status } = jobQueue.enqueue(
      account.email,
      {
        endpoint: 'POST /videos/extend',
        request: {
          mediaGenerationId,
          prompt,
          model: modelSlug,
          duration,
          ...(resolution ? { resolution } : {}),
          count,
        },
        reply_url: params.replyUrl ?? null,
      },
      async ({ jobid: activeJobId, email }) => {
        if (!profilePool) {
          throw new FlowApiError(
            'INTERNAL_ERROR',
            'ProfilePool is not initialized',
            HTTP_STATUS.INTERNAL_ERROR,
          );
        }

        const profile = await profilePool.attach(email);
        const poms = buildPomSet({ ...profile, jobid: activeJobId }, deps);

        if (params.projectId) {
          await poms.workspace.openProject(params.projectId, { waitForData: false });
        }

        await poms.settings.setMode('Video');
        await poms.settings.setModel(modelLabel);

        for (const charId of characterSlots.values()) {
          await poms.composer.attachCharacter(charId);
        }
        for (const voiceId of referenceAudioSlots.values()) {
          await poms.composer.attachVoice(voiceId);
        }
        for (const refId of referenceImageSlots.values()) {
          await poms.composer.attachAsset(refId);
        }

        await poms.mediaMenu.extend(mediaGenerationId, {
          prompt,
          durationSec: duration,
          currentMode: 'Video',
          modelLabel,
          waitForRpc: true,
        });

        const scanned = await poms.workspace.scanMediaGrid({
          type: 'video',
          limit: count,
          wait: true,
        });

        const projectId = params.projectId ?? poms.workspace.getProjectIdFromUrl?.() ?? null;
        const media = await cacheVideoMedia(scanned, {
          email,
          projectId,
          mediaDir,
          db,
          fetchImpl: deps.fetchImpl,
        });

        return {
          jobId: activeJobId,
          media,
        };
      },
    );

    return {
      statusCode: 201,
      body: {
        jobid,
        status,
        type: 'video',
        email: account.email,
        mediaGenerationId,
        model: modelSlug,
        duration,
        ...(resolution ? { resolution } : {}),
        count,
        ...(params.replyRef ? { replyRef: params.replyRef } : {}),
      },
    };
  }

  /**
   * Validate and enqueue a video upscale job (720p, 1080p, or 4K).
   */
  async function upscaleVideo(params = {}) {
    const mediaGenerationId = params.mediaGenerationId ? String(params.mediaGenerationId).trim() : '';
    if (!mediaGenerationId) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter mediaGenerationId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const resolution = normalizeVideoUpscaleResolution(params.resolution);
    const account = resolveAccount(db, params.email, [mediaGenerationId], config);

    if (!jobQueue) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobQueue is not initialized',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const { jobid, status } = jobQueue.enqueue(
      account.email,
      {
        endpoint: 'POST /videos/upscale',
        request: {
          mediaGenerationId,
          resolution,
        },
        reply_url: params.replyUrl ?? null,
      },
      async ({ jobid: activeJobId, email }) => {
        if (!profilePool) {
          throw new FlowApiError(
            'INTERNAL_ERROR',
            'ProfilePool is not initialized',
            HTTP_STATUS.INTERNAL_ERROR,
          );
        }

        const profile = await profilePool.attach(email);
        const poms = buildPomSet({ ...profile, jobid: activeJobId }, deps);

        if (params.projectId) {
          await poms.workspace.openProject(params.projectId, { waitForData: false });
        }

        const upscaleResult = await poms.mediaMenu.upscale(mediaGenerationId, {
          mediaType: 'video',
          resolution,
          currentMode: 'Video',
          waitForRpc: true,
        });

        const scanned = await poms.workspace.scanMediaGrid({
          type: 'video',
          limit: 1,
          wait: false,
        });

        const projectId = params.projectId ?? poms.workspace.getProjectIdFromUrl?.() ?? null;
        const media = scanned.length > 0
          ? await cacheVideoMedia(scanned, {
              email,
              projectId,
              mediaDir,
              db,
              fetchImpl: deps.fetchImpl,
            })
          : [];

        return {
          jobId: activeJobId,
          mediaGenerationId,
          resolution,
          media,
          ...(upscaleResult.rpcEvent ? { rpcEvent: upscaleResult.rpcEvent } : {}),
        };
      },
    );

    return {
      statusCode: 201,
      body: {
        jobid,
        status,
        type: 'video',
        email: account.email,
        mediaGenerationId,
        resolution,
        ...(params.replyRef ? { replyRef: params.replyRef } : {}),
      },
    };
  }

  return {
    generateVideo,
    extendVideo,
    upscaleVideo,
    concatenateVideos,
    gifVideo,
  };
}
