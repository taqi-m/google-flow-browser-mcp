import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { WorkspacePage } from '../pom/WorkspacePage.js';
import { ComposerBar } from '../pom/ComposerBar.js';
import { AgentSettingsDrawer } from '../pom/AgentSettingsDrawer.js';
import { AssetPickerModal } from '../pom/AssetPickerModal.js';
import { MediaActionMenu } from '../pom/MediaActionMenu.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { PACKAGE_ROOT } from '../config.js';

const DEFAULT_MEDIA_DIR = path.resolve(PACKAGE_ROOT, 'data', 'media');

export const IMAGE_MODEL_MAP = Object.freeze({
  'nano-banana-2-lite': 'Nano Banana 2 Lite',
  'nano-banana-2.1': 'Nano Banana 2.1',
  'nano-banana-3': 'Nano Banana 3',
});

const IMAGE_MODEL_ALIASES = Object.freeze({
  'nano-banana-2-lite': 'nano-banana-2-lite',
  'nano banana 2 lite': 'nano-banana-2-lite',
  'imagen-4': 'nano-banana-2-lite',
  'nano-banana-2.1': 'nano-banana-2.1',
  'nano banana 2.1': 'nano-banana-2.1',
  'nano-banana-2': 'nano-banana-2.1',
  'nano banana 2': 'nano-banana-2.1',
  'nano-banana': 'nano-banana-2.1',
  'nano-banana-3': 'nano-banana-3',
  'nano banana 3': 'nano-banana-3',
});

export const VALID_IMAGE_RATIOS = Object.freeze([
  '8:1',
  '4:1',
  '21:9',
  '16:9',
  '3:2',
  '4:3',
  '5:4',
  '1:8',
  '1:4',
  '9:16',
  '2:3',
  '3:4',
  '4:5',
  '1:1',
  'auto',
]);
export const VALID_IMAGE_RESOLUTIONS = Object.freeze(['1K', '2K']);
export const VALID_THINKING_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const MAX_IMAGE_REFS = 10;
export const MAX_IMAGE_CHARACTERS = 7;

export function normalizeImageModel(model) {
  if (model === undefined || model === null || model === '') {
    const slug = 'nano-banana-2-lite';
    return { slug, label: IMAGE_MODEL_MAP[slug] };
  }
  const key = String(model).trim().toLowerCase();
  const slug = IMAGE_MODEL_ALIASES[key];
  if (!slug) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported image model "${model}"`,
      HTTP_STATUS.BAD_REQUEST,
      { model, supported: Object.keys(IMAGE_MODEL_MAP) },
    );
  }
  return { slug, label: IMAGE_MODEL_MAP[slug] };
}

function normalizeImageRatio(aspectRatio, hasRefs, modelSlug) {
  if (aspectRatio === undefined || aspectRatio === null || aspectRatio === '') {
    if (hasRefs && (modelSlug === 'nano-banana-2.1' || modelSlug === 'nano-banana-3')) {
      return 'auto';
    }
    return '16:9';
  }
  const raw = String(aspectRatio).trim().toLowerCase();
  const mapped = raw === 'landscape' ? '16:9' : (raw === 'portrait' ? '9:16' : raw);
  if (!VALID_IMAGE_RATIOS.includes(mapped)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported aspectRatio "${aspectRatio}"`,
      HTTP_STATUS.BAD_REQUEST,
      { aspectRatio, supported: VALID_IMAGE_RATIOS },
    );
  }
  if (mapped === 'auto' && !hasRefs) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      'aspectRatio "auto" requires at least one reference image or character',
      HTTP_STATUS.BAD_REQUEST,
    );
  }
  return mapped;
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

function validateInlineImageMentions(prompt, referenceSlots, characterSlots) {
  const mentionRegex = /@(character|reference)_(\d+)\b/gi;
  for (const match of prompt.matchAll(mentionRegex)) {
    const kind = match[1].toLowerCase();
    const index = Number(match[2]);
    const slotKey = `${kind}_${index}`;
    if (kind === 'character') {
      if (index < 1 || index > MAX_IMAGE_CHARACTERS || !characterSlots.has(slotKey)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `'${slotKey}' was not provided in the request body`,
          HTTP_STATUS.BAD_REQUEST,
          { slot: slotKey },
        );
      }
    } else if (kind === 'reference') {
      if (index < 1 || index > MAX_IMAGE_REFS || !referenceSlots.has(slotKey)) {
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
  let sniffer = context.sniffer ?? deps.sniffer ?? null;
  if (!sniffer && typeof deps.snifferFactory === 'function' && context.page) {
    sniffer = deps.snifferFactory(context.page);
  }
  if (!sniffer && context.page) {
    sniffer = new NetworkSniffer(context.page);
  }
  const baseOpts = {
    page: context.page,
    smartLocator: deps.smartLocator,
    sniffer,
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

async function cacheImageMedia(items, { email, projectId, mediaDir, db, fetchImpl = fetch }) {
  const targetDir = path.resolve(mediaDir || DEFAULT_MEDIA_DIR);
  fs.mkdirSync(targetDir, { recursive: true });

  const cached = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const mediaId = item.mediaGenerationId ?? `img_${Date.now()}_${i}`;
    const safeId = sanitizeFileId(mediaId);
    let localPath = null;

    if (item.encodedImage) {
      localPath = path.join(targetDir, `${safeId}.png`);
      fs.writeFileSync(localPath, Buffer.from(item.encodedImage, 'base64'));
    } else if (item.url && typeof fetchImpl === 'function') {
      try {
        const res = await fetchImpl(item.url);
        if (res?.ok && typeof res.arrayBuffer === 'function') {
          const buf = Buffer.from(await res.arrayBuffer());
          localPath = path.join(targetDir, `${safeId}.png`);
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
      media_type: 'image',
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

function normalizeImageResolution(resolution, modelSlug) {
  if (resolution === undefined || resolution === null || resolution === '') {
    return null;
  }
  const normalized = String(resolution).trim().toUpperCase();
  if (!VALID_IMAGE_RESOLUTIONS.includes(normalized)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Unsupported image resolution "${resolution}". Expected one of: ${VALID_IMAGE_RESOLUTIONS.join(', ')}`,
      HTTP_STATUS.BAD_REQUEST,
      { resolution, supported: VALID_IMAGE_RESOLUTIONS },
    );
  }
  if (modelSlug !== 'nano-banana-3') {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `resolution is only supported on nano-banana-3 (got ${modelSlug})`,
      HTTP_STATUS.BAD_REQUEST,
      { model: modelSlug, resolution: normalized },
    );
  }
  return normalized;
}

function normalizeUpscaleResolution(resolution) {
  if (resolution === undefined || resolution === null || resolution === '') {
    return '2K';
  }
  const trimmed = String(resolution).trim().toLowerCase();
  if (trimmed === '2k') {
    return '2K';
  }
  if (trimmed === '4k') {
    return '4K';
  }
  throw new FlowApiError(
    'VALIDATION_ERROR',
    `Unsupported image upscale resolution "${resolution}". Expected "2K" or "4K"`,
    HTTP_STATUS.BAD_REQUEST,
    { resolution },
  );
}

/**
 * Create the images domain service bound to shared runtime dependencies.
 */
export function createImagesService(deps = {}) {
  const { db, jobQueue, profilePool, config = {} } = deps;
  const mediaDir = deps.mediaDir ?? config.mediaDir ?? DEFAULT_MEDIA_DIR;

  /**
   * Validate and enqueue an image generation job, returning 201 + jobid immediately.
   */
  async function generateImage(params = {}) {
    if (!params.prompt || typeof params.prompt !== 'string' || !params.prompt.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter prompt is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const prompt = params.prompt.trim();
    const { slug: modelSlug, label: modelLabel } = normalizeImageModel(params.model);

    const count = params.count === undefined ? 4 : Number(params.count);
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid count "${params.count}". Expected an integer between 1 and 4`,
        HTTP_STATUS.BAD_REQUEST,
        { count: params.count },
      );
    }

    if (params.seed !== undefined) {
      const seed = Number(params.seed);
      if (!Number.isInteger(seed) || seed < 0) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `Invalid seed "${params.seed}". Expected a non-negative integer`,
          HTTP_STATUS.BAD_REQUEST,
          { seed: params.seed },
        );
      }
    }

    const referenceSlots = collectIndexedSlots(params, 'reference', MAX_IMAGE_REFS);
    if (Array.isArray(params.references)) {
      params.references.forEach((ref, idx) => {
        const key = `reference_${idx + 1}`;
        if (!referenceSlots.has(key) && ref) {
          referenceSlots.set(key, String(ref).trim());
        }
      });
    }
    const characterSlots = collectIndexedSlots(params, 'character', MAX_IMAGE_CHARACTERS);
    if (Array.isArray(params.characters)) {
      params.characters.forEach((ch, idx) => {
        const key = `character_${idx + 1}`;
        if (!characterSlots.has(key) && ch) {
          characterSlots.set(key, String(ch).trim());
        }
      });
    }

    const totalRefs = referenceSlots.size + characterSlots.size;
    if (totalRefs > MAX_IMAGE_REFS) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Too many references (${totalRefs}); maximum allowed is ${MAX_IMAGE_REFS}`,
        HTTP_STATUS.BAD_REQUEST,
        { count: totalRefs, max: MAX_IMAGE_REFS },
      );
    }

    validateInlineImageMentions(prompt, referenceSlots, characterSlots);

    const aspectRatio = normalizeImageRatio(params.aspectRatio ?? params.ratio, totalRefs > 0, modelSlug);
    const resolution = normalizeImageResolution(params.resolution, modelSlug);

    let thinkingLevel = null;
    if (params.thinkingLevel !== undefined && params.thinkingLevel !== null) {
      if (modelSlug !== 'nano-banana-2.1' && modelSlug !== 'nano-banana-3') {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `thinkingLevel is only supported on nano-banana-2.1 and nano-banana-3 (got ${modelSlug})`,
          HTTP_STATUS.BAD_REQUEST,
          { model: modelSlug, thinkingLevel: params.thinkingLevel },
        );
      }
      const level = String(params.thinkingLevel).trim().toLowerCase();
      if (!VALID_THINKING_LEVELS.includes(level)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `Invalid thinkingLevel "${params.thinkingLevel}". Expected: ${VALID_THINKING_LEVELS.join(', ')}`,
          HTTP_STATUS.BAD_REQUEST,
          { thinkingLevel: params.thinkingLevel },
        );
      }
      thinkingLevel = level;
    }

    const allRefIds = [...referenceSlots.values(), ...characterSlots.values()];
    const account = resolveAccount(db, params.email, allRefIds, config);

    if (thinkingLevel && (thinkingLevel === 'low' || thinkingLevel === 'medium') && account.tier === 'free') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `thinkingLevel "${thinkingLevel}" requires a paid Google AI plan`,
        HTTP_STATUS.BAD_REQUEST,
        { thinkingLevel, tier: account.tier },
      );
    }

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
        endpoint: 'POST /images',
        request: {
          prompt,
          model: modelSlug,
          aspectRatio,
          count,
          ...(resolution ? { resolution } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(params.seed !== undefined ? { seed: Number(params.seed) } : {}),
          references: [...referenceSlots.values()],
          characters: [...characterSlots.values()],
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

        await poms.settings.setMode('Image');
        await poms.settings.setModel(modelLabel);
        if (aspectRatio !== 'auto') {
          await poms.settings.setRatio(aspectRatio);
        }
        await poms.settings.setCount(count);
        if (resolution) {
          await poms.settings.setResolution(resolution);
        }
        if (thinkingLevel) {
          await poms.settings.setThinking(thinkingLevel);
        }

        for (const charId of characterSlots.values()) {
          await poms.composer.attachCharacter(charId);
        }
        for (const refId of referenceSlots.values()) {
          await poms.composer.attachAsset(refId);
        }

        await poms.composer.submitPrompt(prompt, {
          mode: 'Image',
          modelLabel,
          ratio: aspectRatio === 'auto' ? undefined : aspectRatio,
          waitForWorkflow: true,
        });

        const scanned = await poms.workspace.scanMediaGrid({
          type: 'image',
          limit: count,
          wait: true,
        });

        const projectId = params.projectId ?? poms.workspace.getProjectIdFromUrl?.() ?? null;
        const media = await cacheImageMedia(scanned, {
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
        type: 'image',
        email: account.email,
        model: modelSlug,
        aspectRatio,
        count,
        ...(resolution ? { resolution } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(params.replyRef ? { replyRef: params.replyRef } : {}),
      },
    };
  }

  /**
   * Upscale a generated image to 2K or 4K via MediaActionMenu.
   */
  async function upscaleImage(params = {}) {
    const mediaGenerationId = params.mediaGenerationId ? String(params.mediaGenerationId).trim() : '';
    if (!mediaGenerationId) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Parameter mediaGenerationId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const resolution = normalizeUpscaleResolution(params.resolution);
    const account = resolveAccount(db, params.email, [mediaGenerationId], config);

    if (resolution === '4K' && account.tier && String(account.tier).toLowerCase() !== 'ultra') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        '4k upscaling is not available for this account',
        HTTP_STATUS.BAD_REQUEST,
        { resolution, tier: account.tier },
      );
    }

    if (!profilePool) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'ProfilePool is not initialized',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    const profile = await profilePool.attach(account.email);
    const poms = buildPomSet(profile, deps);

    if (params.projectId) {
      await poms.workspace.openProject(params.projectId, { waitForData: false });
    }

    const asset = db?.assets?.get?.(mediaGenerationId) ?? null;
    await poms.settings.setMode('Image');

    const result = await poms.mediaMenu.upscale(mediaGenerationId, {
      mediaType: 'image',
      resolution,
      currentMode: 'Image',
      waitForRpc: true,
      timeoutMs: 4000,
      name: asset?.name ?? null,
      url: asset?.remote_url ?? asset?.url ?? null,
    });

    return {
      statusCode: 200,
      body: {
        mediaGenerationId,
        resolution,
        mode: result.mode,
        email: account.email,
        ...(result.rpcEvent ? { rpcEvent: result.rpcEvent } : {}),
      },
    };
  }

  return {
    generateImage,
    upscaleImage,
  };
}
