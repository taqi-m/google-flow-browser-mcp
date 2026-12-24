import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb } from '../../src/state/db.js';
import { JobQueue } from '../../src/state/job-queue.js';
import { FlowApiError } from '../../src/state/errors.js';
import { createImagesService, normalizeImageModel } from '../../src/services/images.service.js';
import {
  createVideosService,
  normalizeVideoModel,
  concatenateVideos,
  gifVideo,
} from '../../src/services/videos.service.js';

function createTestHarness(accountOverrides = {}) {
  const store = initDb(':memory:', { config: false });
  const jobQueue = new JobQueue(store);
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-media-test-'));

  const account = {
    email: 'creator@example.com',
    tier: 'ultra',
    credits: 1000,
    status: 'active',
    is_default: 1,
    ...accountOverrides,
  };
  store.accounts.upsert(account);

  const calls = [];
  const scannedItems = {
    image: [
      {
        mediaGenerationId: 'img_gen_001',
        url: 'https://flow.google.com/asb/img_gen_001.png',
        type: 'image',
        status: 'ready',
        prompt: 'test image',
      },
    ],
    video: [
      {
        mediaGenerationId: 'vid_gen_001',
        url: 'https://flow.google.com/asb/vid_gen_001.mp4',
        type: 'video',
        status: 'ready',
        prompt: 'test video',
      },
    ],
  };

  const mockPoms = {
    workspace: {
      async openProject(projectId) {
        calls.push(['workspace.openProject', projectId]);
        return { projectId };
      },
      getProjectIdFromUrl() {
        return 'proj_default';
      },
      async scanMediaGrid(opts = {}) {
        calls.push(['workspace.scanMediaGrid', opts]);
        return opts.type === 'video' ? scannedItems.video : scannedItems.image;
      },
    },
    composer: {
      async attachCharacter(id) {
        calls.push(['composer.attachCharacter', id]);
        return `@character_${id}`;
      },
      async attachVoice(id) {
        calls.push(['composer.attachVoice', id]);
        return `@voice_${id}`;
      },
      async attachAsset(id) {
        calls.push(['composer.attachAsset', id]);
        return `@${id}`;
      },
      async submitPrompt(prompt, expected) {
        calls.push(['composer.submitPrompt', prompt, expected]);
        return { submitted: true, mode: expected.mode, model: expected.modelLabel };
      },
    },
    settings: {
      async setMode(mode) {
        calls.push(['settings.setMode', mode]);
        return mode;
      },
      async setModel(modelLabel) {
        calls.push(['settings.setModel', modelLabel]);
        return modelLabel;
      },
      async setRatio(ratio) {
        calls.push(['settings.setRatio', ratio]);
        return ratio;
      },
      async setCount(count) {
        calls.push(['settings.setCount', count]);
        return count;
      },
      async setDuration(duration) {
        calls.push(['settings.setDuration', duration]);
        return duration;
      },
      async setThinking(level) {
        calls.push(['settings.setThinking', level]);
        return level;
      },
      async setResolution(resolution) {
        calls.push(['settings.setResolution', resolution]);
        return resolution;
      },
    },
    mediaMenu: {
      async upscale(id, opts) {
        calls.push(['mediaMenu.upscale', id, opts]);
        return { mediaGenerationId: id, mode: opts.mediaType === 'image' ? 'Image' : 'Video', resolution: opts.resolution, rpcEvent: { ok: true } };
      },
      async extend(id, opts) {
        calls.push(['mediaMenu.extend', id, opts]);
        return { mediaGenerationId: id, mode: 'Video', durationSec: opts.durationSec, rpcEvent: { ok: true } };
      },
      async editV2V(id, opts) {
        calls.push(['mediaMenu.editV2V', id, opts]);
        return { mediaGenerationId: id, opened: true, submitted: Boolean(opts.submit) };
      },
    },
  };

  const profilePool = {
    async attach(email) {
      calls.push(['profilePool.attach', email]);
      return { email, page: {}, context: {} };
    },
  };

  const fetchImpl = async () => ({
    ok: true,
    async arrayBuffer() {
      return Buffer.from('mock-media-bytes');
    },
  });

  const deps = {
    db: store,
    jobQueue,
    profilePool,
    mediaDir,
    fetchImpl,
    pomFactory: () => mockPoms,
  };

  const cleanup = () => {
    store.close();
    fs.rmSync(mediaDir, { recursive: true, force: true });
  };

  return { store, jobQueue, mediaDir, calls, deps, cleanup };
}

describe('media-assets images.service.js & videos.service.js', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()();
    }
  });

  it('maps image model slugs and deprecated aliases cleanly', () => {
    assert.deepEqual(normalizeImageModel(), { slug: 'nano-banana-2-lite', label: 'Nano Banana 2 Lite' });
    assert.deepEqual(normalizeImageModel('nano-banana-2.1'), { slug: 'nano-banana-2.1', label: 'Nano Banana 2.1' });
    assert.deepEqual(normalizeImageModel('nano-banana-2'), { slug: 'nano-banana-2.1', label: 'Nano Banana 2.1' });
    assert.deepEqual(normalizeImageModel('nano-banana-3'), { slug: 'nano-banana-3', label: 'Nano Banana 3' });
    assert.deepEqual(normalizeImageModel('Nano Banana 3'), { slug: 'nano-banana-3', label: 'Nano Banana 3' });
    assert.deepEqual(normalizeImageModel('imagen-4'), { slug: 'nano-banana-2-lite', label: 'Nano Banana 2 Lite' });
    assert.throws(
      () => normalizeImageModel('nano-banana-pro'),
      (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );
  });

  it('generateImage supports nano-banana-3 with resolution 1K/2K and validates resolution', async () => {
    const h = createTestHarness();
    cleanups.push(h.cleanup);

    const images = createImagesService(h.deps);
    const res2k = await images.generateImage({
      prompt: 'Nano Banana 3 2K shot',
      model: 'nano-banana-3',
      resolution: '2k',
      count: 1,
    });
    assert.equal(res2k.statusCode, 201);
    assert.equal(res2k.body.model, 'nano-banana-3');
    assert.equal(res2k.body.resolution, '2K');

    const res1k = await images.generateImage({
      prompt: 'Nano Banana 3 1K shot',
      model: 'Nano Banana 3',
      resolution: '1K',
      count: 1,
    });
    assert.equal(res1k.statusCode, 201);
    assert.equal(res1k.body.model, 'nano-banana-3');
    assert.equal(res1k.body.resolution, '1K');

    await h.jobQueue.waitForIdle('creator@example.com');
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setModel' && arg === 'Nano Banana 3'));
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setResolution' && arg === '2K'));
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setResolution' && arg === '1K'));

    const res219 = await images.generateImage({
      prompt: 'Cinematic wide shot',
      model: 'nano-banana-2.1',
      aspectRatio: '21:9',
      count: 1,
    });
    assert.equal(res219.statusCode, 201);
    assert.equal(res219.body.aspectRatio, '21:9');
    await h.jobQueue.waitForIdle('creator@example.com');

    await assert.rejects(
      () => images.generateImage({ prompt: 'bad res', model: 'nano-banana-3', resolution: '4K' }),
      (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: 'unsupported model res', model: 'nano-banana-2', resolution: '2K' }),
      (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );
  });

  it('generateImage returns 201 + jobid immediately, drives POMs, and caches media in data/media', async () => {
    const h = createTestHarness();
    cleanups.push(h.cleanup);

    const images = createImagesService(h.deps);
    const res = await images.generateImage({
      prompt: '@character_1 standing beside @reference_1 at sunset',
      model: 'nano-banana-2',
      aspectRatio: '16:9',
      count: 2,
      thinkingLevel: 'medium',
      character_1: 'char_001',
      reference_1: 'ref_001',
    });

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'created');
    assert.equal(res.body.model, 'nano-banana-2.1');
    assert.equal(res.body.count, 2);
    assert.equal(res.body.thinkingLevel, 'medium');
    assert.ok(res.body.jobid);

    await h.jobQueue.waitForIdle('creator@example.com');
    const job = h.store.jobs.get(res.body.jobid);
    assert.equal(job.status, 'completed');

    const response = JSON.parse(job.response_json);
    assert.equal(response.media.length, 1);
    assert.ok(response.media[0].localPath.startsWith(h.mediaDir));
    assert.ok(fs.existsSync(response.media[0].localPath));
    assert.ok(h.store.assets.get('img_gen_001'));

    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setMode' && arg === 'Image'));
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setModel' && arg === 'Nano Banana 2.1'));
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setThinking' && arg === 'medium'));
    assert.ok(h.calls.some(([name, arg]) => name === 'composer.attachCharacter' && arg === 'char_001'));
    assert.ok(h.calls.some(([name, arg]) => name === 'composer.attachAsset' && arg === 'ref_001'));
  });

  it('generateImage validates prompt, count, refs limit, thinkingLevel, and inline mentions', async () => {
    const h = createTestHarness({ tier: 'free' });
    cleanups.push(h.cleanup);
    const images = createImagesService(h.deps);

    await assert.rejects(
      () => images.generateImage({}),
      (err) => err instanceof FlowApiError && err.code === 'VALIDATION_ERROR' && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: 'test', count: 5 }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: 'test', model: 'nano-banana-pro', thinkingLevel: 'low' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: 'test', model: 'nano-banana-2', thinkingLevel: 'low' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: '@character_1 smiling' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({ prompt: 'test', aspectRatio: 'auto' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => images.generateImage({
        prompt: 'too many refs',
        references: Array.from({ length: 11 }, (_, i) => `ref_${i + 1}`),
      }),
      (err) => err instanceof FlowApiError && err.code === 'LIMIT_EXCEEDED' && err.statusCode === 400,
    );
  });

  it('upscaleImage calls MediaActionMenu.upscale for 2K/4K and rejects 4K on free tier', async () => {
    const hUltra = createTestHarness({ tier: 'ultra' });
    cleanups.push(hUltra.cleanup);
    const imagesUltra = createImagesService(hUltra.deps);

    const res = await imagesUltra.upscaleImage({
      mediaGenerationId: 'img_gen_001',
      resolution: '4k',
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.resolution, '4K');
    assert.ok(hUltra.calls.some(([name, id, opts]) => name === 'mediaMenu.upscale' && id === 'img_gen_001' && opts.resolution === '4K'));

    const hFree = createTestHarness({ tier: 'free' });
    cleanups.push(hFree.cleanup);
    const imagesFree = createImagesService(hFree.deps);
    await assert.rejects(
      () => imagesFree.upscaleImage({ mediaGenerationId: 'img_gen_001', resolution: '4K' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
  });

  it('maps video model slugs and generates video with Omni 1.2 (3-15s, 360p, @character, @voice)', async () => {
    assert.deepEqual(normalizeVideoModel('omni-flash-1.2'), { slug: 'omni-flash-1.2', label: 'Omni Flash 1.2' });
    assert.deepEqual(normalizeVideoModel('veo-3.1-fast'), { slug: 'veo-3.1-fast', label: 'Veo 3.1 - Fast' });

    const h = createTestHarness();
    cleanups.push(h.cleanup);
    const videos = createVideosService(h.deps);

    const res = await videos.generateVideo({
      prompt: '@character_1 walks in rain saying @referenceAudio_1',
      model: 'omni-flash-1.2',
      duration: 12,
      resolution: '360p',
      aspectRatio: 'portrait',
      character_1: 'char_001',
      referenceAudio_1: 'Charon',
      referenceImage_1: 'ref_001',
    });

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'created');
    assert.equal(res.body.model, 'omni-flash-1.2');
    assert.equal(res.body.duration, 12);
    assert.equal(res.body.resolution, '360p');
    assert.equal(res.body.aspectRatio, '9:16');

    await h.jobQueue.waitForIdle('creator@example.com');
    const job = h.store.jobs.get(res.body.jobid);
    assert.equal(job.status, 'completed');
    const response = JSON.parse(job.response_json);
    assert.ok(fs.existsSync(response.media[0].localPath));

    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setMode' && arg === 'Video'));
    assert.ok(h.calls.some(([name, arg]) => name === 'settings.setDuration' && arg === 12));
    assert.ok(h.calls.some(([name, arg]) => name === 'composer.attachVoice' && arg === 'Charon'));
  });

  it('generateVideo supports Omni V2V mode and validates frames/refs/models', async () => {
    const h = createTestHarness();
    cleanups.push(h.cleanup);
    const videos = createVideosService(h.deps);

    const v2vRes = await videos.generateVideo({
      prompt: 'Add neon rain reflections',
      model: 'omni-flash-1.2',
      referenceVideo_1: 'vid_src_001',
      startFrameIndex_1: 0,
      endFrameIndex_1: 240,
    });

    assert.equal(v2vRes.statusCode, 201);
    await h.jobQueue.waitForIdle('creator@example.com');
    assert.ok(h.calls.some(([name, id, opts]) => name === 'mediaMenu.editV2V' && id === 'vid_src_001' && opts.submit === true));

    await assert.rejects(
      () => videos.generateVideo({ prompt: 'bad res', model: 'veo-3.1-fast', resolution: '360p' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => videos.generateVideo({ prompt: 'end only', endImage: 'img_end' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => videos.generateVideo({ prompt: 'bad v2v', model: 'veo-3.1-fast', referenceVideo_1: 'vid_1' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => videos.generateVideo({ prompt: 'edit @referenceVideo_1', model: 'omni-flash-1.2', referenceVideo_1: 'vid_1' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => videos.generateVideo({ prompt: 'test', model: 'veo-3.1-quality', referenceImage_1: 'img_1' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
  });

  it('extendVideo and upscaleVideo enqueue jobs and drive MediaActionMenu', async () => {
    const h = createTestHarness();
    cleanups.push(h.cleanup);
    const videos = createVideosService(h.deps);

    const extRes = await videos.extendVideo({
      mediaGenerationId: 'vid_gen_001',
      prompt: 'Camera pans up to the stars',
      duration: 6,
    });
    assert.equal(extRes.statusCode, 201);
    assert.equal(extRes.body.duration, 6);

    await assert.rejects(
      () => videos.extendVideo({ mediaGenerationId: 'vid_gen_001', prompt: 'fail', model: 'veo-3.1-fast' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => videos.extendVideo({ mediaGenerationId: 'vid_gen_001', prompt: 'fail', duration: 11 }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    const upRes = await videos.upscaleVideo({
      mediaGenerationId: 'vid_gen_001',
      resolution: '1080p',
    });
    assert.equal(upRes.statusCode, 201);
    assert.equal(upRes.body.resolution, '1080p');

    await h.jobQueue.waitForIdle('creator@example.com');
    assert.ok(h.calls.some(([name, id, opts]) => name === 'mediaMenu.extend' && id === 'vid_gen_001' && opts.durationSec === 6));
    assert.ok(h.calls.some(([name, id, opts]) => name === 'mediaMenu.upscale' && id === 'vid_gen_001' && opts.resolution === '1080p'));
  });

  it('concatenateVideos and gifVideo throw FlowApiError NOT_IMPLEMENTED (501)', () => {
    assert.throws(
      () => concatenateVideos(),
      (err) => err instanceof FlowApiError && err.code === 'NOT_IMPLEMENTED' && err.statusCode === 501 && err.message === 'Endpoint excluded in local build',
    );
    assert.throws(
      () => gifVideo(),
      (err) => err instanceof FlowApiError && err.code === 'NOT_IMPLEMENTED' && err.statusCode === 501 && err.message === 'Endpoint excluded in local build',
    );
  });
});
