import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { initDb } from '../../src/state/db.js';
import { FlowApiError } from '../../src/state/errors.js';
import { JobQueue } from '../../src/state/job-queue.js';
import { AgentHealer } from '../../src/browser/healer/agent-healer.js';
import { assertSafeUserDataDir } from '../../src/browser/profile-pool.js';
import { AccountsService } from '../../src/services/accounts.service.js';
import { JobsService } from '../../src/services/jobs.service.js';
import {
  AssetsService,
  IMAGE_MAX_BYTES,
  MAX_BULK_DELETE,
  VIDEO_MAX_BYTES,
} from '../../src/services/assets.service.js';

function createMockProfilePool() {
  const attached = new Map();
  const registrations = new Map();

  return {
    attached,
    registrations,
    registerAccount(email, opts = {}) {
      if (opts.userDataDir) {
        assertSafeUserDataDir(opts.userDataDir);
      }
      const record = {
        email,
        userDataDir: opts.userDataDir ?? path.join(os.tmpdir(), 'flow-profile-test'),
        cdpPort: opts.cdpPort ?? 9223,
        headless: opts.headless ?? false,
      };
      registrations.set(email, record);
      return record;
    },
    async attach(email, opts = {}) {
      const reg = registrations.get(email) ?? {};
      const entry = {
        email,
        userDataDir: opts.userDataDir ?? reg.userDataDir ?? null,
        cdpPort: opts.cdpPort ?? reg.cdpPort ?? 9223,
        page: { url: () => 'https://flow.google.com/' },
      };
      attached.set(email, entry);
      return entry;
    },
    get(email) {
      return attached.get(email) ?? null;
    },
    async detach(email) {
      return attached.delete(email);
    },
  };
}

describe('AccountsService', () => {
  let repos;

  beforeEach(() => {
    repos = initDb(':memory:', { config: false });
  });

  afterEach(() => {
    repos.close();
  });

  it('registers, lists, inspects live account info, and deletes accounts', async () => {
    const profilePool = createMockProfilePool();
    const service = new AccountsService({
      repos,
      profilePool,
      snifferFactory: () => ({ attach() {} }),
      dashboardFactory: () => ({
        async getAccountInfo() {
          return {
            email: 'alice@example.com',
            name: 'Alice',
            tier: 'PAYGATE_TIER_TWO',
            credits: 1250,
            enabledModels: ['nano-banana-2', 'veo-3.1-fast'],
          };
        },
      }),
    });

    assert.deepEqual(service.listAccounts(), {});

    const reg = await service.registerAccount({
      email: 'alice@example.com',
      userDataDir: path.join(os.tmpdir(), 'User Data-Flow-Test'),
      cdpPort: 9224,
      isDefault: true,
    });
    assert.equal(reg.email, 'alice@example.com');
    assert.equal(reg.health, 'OK');
    assert.equal(reg.attached, true);

    const listed = service.listAccounts();
    assert.equal(listed['alice@example.com'].health, 'OK');
    assert.equal(listed['alice@example.com'].cdpPort, 9224);

    const live = await service.getAccount('alice@example.com');
    assert.equal(live.credits.credits, 1250);
    assert.equal(live.credits.userPaygateTier, 'PAYGATE_TIER_TWO');
    assert.deepEqual(live.models.enabledModels, ['nano-banana-2', 'veo-3.1-fast']);
    assert.equal(repos.accounts.get('alice@example.com').credits, 1250);

    const del = await service.deleteAccount('alice@example.com');
    assert.deepEqual(del, { deleted: true, email: 'alice@example.com' });
    assert.equal(repos.accounts.get('alice@example.com'), null);
    assert.equal(profilePool.get('alice@example.com'), null);
  });

  it('respects live o30O0e profile email when it differs from seeded account', async () => {
    repos.accounts.upsert({
      email: 'stale@example.com',
      user_data_dir: path.join(os.tmpdir(), 'User Data-Flow-Test'),
      cdp_port: 9223,
      status: 'seeded',
      is_default: 1,
    });

    const profilePool = createMockProfilePool();
    const service = new AccountsService({
      repos,
      profilePool,
      snifferFactory: () => ({ attach() {} }),
      dashboardFactory: () => ({
        async getAccountInfo() {
          return {
            email: 'live@example.com',
            name: 'Live User',
            tier: 'PAYGATE_TIER_ONE',
            credits: 1050,
            enabledModels: ['nano-banana-2'],
          };
        },
      }),
    });

    const live = await service.getAccount('stale@example.com', { refresh: true });
    assert.equal(live.email, 'live@example.com');
    assert.equal(live.credits.credits, 1050);
    assert.equal(repos.accounts.get('stale@example.com'), null);
    const saved = repos.accounts.get('live@example.com');
    assert.ok(saved);
    assert.equal(saved.is_default, 1);
    assert.equal(saved.status, 'OK');
  });

  it('rejects default Chrome User Data dir and unknown accounts', async () => {
    const profilePool = createMockProfilePool();
    const service = new AccountsService({ repos, profilePool });

    await assert.rejects(
      () => service.registerAccount({ email: 'bob@example.com', userDataDir: 'C:\\Google\\Chrome\\User Data' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400 && err.code === 'INVALID_PROFILE_DIR',
    );

    await assert.rejects(
      () => service.getAccount('missing@example.com'),
      (err) => err instanceof FlowApiError && err.statusCode === 404,
    );
  });

  it('provides local native-browser captcha stubs and refuses external solver keys', () => {
    const service = new AccountsService({ repos });

    const providers = service.getCaptchaProviders();
    assert.equal(providers.mode, 'native-browser');
    assert.deepEqual(providers.providers, ['native-browser']);

    const setRes = service.setCaptchaProviders({ mode: 'native-browser' });
    assert.equal(setRes.mode, 'native-browser');

    assert.throws(
      () => service.setCaptchaProviders({ CapSolver: 'secret-key' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    const stats = service.getCaptchaStats({ date: '2026-12-08' });
    assert.equal(stats.mode, 'native-browser');
    assert.deepEqual(stats.provider_ranking, ['native-browser']);
  });
});

describe('JobsService', () => {
  let repos;

  beforeEach(() => {
    repos = initDb(':memory:', { config: false });
  });

  afterEach(() => {
    repos.close();
  });

  it('lists queue depth, retrieves jobs, and resolves pending heals', async () => {
    const jobQueue = new JobQueue(repos);
    const agentHealer = new AgentHealer({ jobQueue, repos });
    const service = new JobsService({ repos, jobQueue, agentHealer });

    const { jobid } = jobQueue.enqueue(
      'alice@example.com',
      { endpoint: 'POST /images', request: { prompt: 'sunset' } },
      async ({ pauseForHeal }) => {
        const resolution = await pauseForHeal({
          heal_id: 'heal-1',
          control_key: 'composer.submitButton',
          aria_snapshot: 'button "Send"',
        });
        return { healedWith: resolution, media: [{ mediaGenerationId: 'img-1' }] };
      },
    );

    // Allow microtask to start job and hit pauseForHeal
    await new Promise((resolve) => setTimeout(resolve, 20));

    const summary = service.listJobs();
    assert.equal(summary.pendingHeals.length, 1);
    assert.equal(summary.pendingHeals[0].healId, 'heal-1');

    const pausedJob = service.getJob(jobid);
    assert.equal(pausedJob.status, 'healing_required');
    assert.equal(pausedJob.heal.healId, 'heal-1');

    const resolved = service.resolveHeal('heal-1', [{ type: 'role', role: 'button', name: 'Send' }]);
    assert.deepEqual(resolved, { healId: 'heal-1', status: 'resolved' });

    await jobQueue.waitForIdle('alice@example.com');

    const completedJob = service.getJob(jobid);
    assert.equal(completedJob.status, 'completed');
    assert.deepEqual(completedJob.response.media, [{ mediaGenerationId: 'img-1' }]);

    assert.throws(
      () => service.getJob('nonexistent-job'),
      (err) => err instanceof FlowApiError && err.statusCode === 404,
    );
  });
});

describe('AssetsService', () => {
  let repos;
  let tmpDir;

  beforeEach(() => {
    repos = initDb(':memory:', { config: false });
    repos.accounts.upsert({ email: 'alice@example.com', is_default: 1, status: 'OK' });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-assets-test-'));
  });

  afterEach(() => {
    repos.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates upload MIME types and file size limits before touching Chrome', async () => {
    let pickerTouched = false;
    const service = new AssetsService({
      repos,
      profilePool: createMockProfilePool(),
      uploadsDir: tmpDir,
      snifferFactory: () => ({ attach() {} }),
      assetPickerFactory: () => {
        pickerTouched = true;
        return {
          async open() {},
          async uploadFile() {
            return { mediaGenerationId: 'user:1-email:aa-image:1', url: 'https://flow.google.com/asb/1' };
          },
        };
      },
    });

    await assert.rejects(
      () => service.uploadAsset('alice@example.com', { buffer: Buffer.from('abc'), contentType: 'image/gif' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
    assert.equal(pickerTouched, false);

    const oversizedImage = path.join(tmpDir, 'huge.png');
    fs.writeFileSync(oversizedImage, Buffer.alloc(1));
    fs.truncateSync(oversizedImage, IMAGE_MAX_BYTES + 1);

    await assert.rejects(
      () => service.uploadAsset('alice@example.com', { filePath: oversizedImage, contentType: 'image/png' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400 && err.code === 'LIMIT_EXCEEDED',
    );
    assert.equal(pickerTouched, false);

    const oversizedVideo = path.join(tmpDir, 'huge.mp4');
    fs.writeFileSync(oversizedVideo, Buffer.alloc(1));
    fs.truncateSync(oversizedVideo, VIDEO_MAX_BYTES + 1);

    await assert.rejects(
      () => service.uploadAsset('alice@example.com', { filePath: oversizedVideo, contentType: 'video/mp4' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400 && err.code === 'LIMIT_EXCEEDED',
    );
    assert.equal(pickerTouched, false);

    const uploaded = await service.uploadAsset('alice@example.com', {
      buffer: Buffer.from('png-bytes'),
      contentType: 'image/png',
      projectId: 'proj-1',
    });
    assert.equal(pickerTouched, true);
    assert.equal(uploaded.mediaGenerationId.mediaGenerationId, 'user:1-email:aa-image:1');
    assert.equal(repos.assets.get('user:1-email:aa-image:1').is_upload, 1);
  });

  it('lists projects/media, resolves signed URLs and raw video streams, and enforces batch delete limit', async () => {
    let bulkDeleteCalled = false;
    repos.assets.upsert({
      media_id: 'img-1',
      email: 'alice@example.com',
      project_id: 'proj-1',
      media_type: 'IMAGE',
      is_upload: 1,
      remote_url: 'https://cdn.example.com/img-1.png',
    });
    repos.assets.upsert({
      media_id: 'vid-1',
      email: 'alice@example.com',
      project_id: 'proj-1',
      media_type: 'VIDEO',
      is_upload: 0,
      remote_url: 'https://cdn.example.com/vid-1.mp4',
    });

    const service = new AssetsService({
      repos,
      profilePool: createMockProfilePool(),
      snifferFactory: () => ({ attach() {} }),
      dashboardFactory: () => ({
        async listProjects() {
          return [{ projectId: 'proj-1', title: 'Main' }];
        },
      }),
      workspaceFactory: () => ({
        async openProject() {},
        async scanMediaGrid() {
          return [
            { mediaGenerationId: 'img-1', type: 'image', url: 'https://cdn.example.com/img-1.png' },
            { mediaGenerationId: 'vid-1', type: 'video', url: 'https://cdn.example.com/vid-1.mp4' },
          ];
        },
        async bulkDelete(ids) {
          bulkDeleteCalled = true;
          return { deleted: ids.length };
        },
      }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          },
        }),
      }),
    });

    const projects = await service.listProjects('alice@example.com');
    assert.equal(projects.projects.length, 1);

    const media = await service.listMedia('alice@example.com', { projectId: 'proj-1' });
    assert.equal(media.count, 2);
    assert.equal(media.likelyUploads, 1);

    const signed = await service.getAsset('img-1');
    assert.deepEqual(signed, { url: 'https://cdn.example.com/img-1.png', mediaGenerationId: 'img-1' });

    await assert.rejects(
      () => service.getAsset('img-1', { raw: 'true' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    const rawVideo = await service.getAsset('vid-1', { raw: 'true' });
    assert.equal(rawVideo.contentType, 'video/mp4');
    assert.ok(rawVideo.stream);

    const tooManyIds = Array.from({ length: MAX_BULK_DELETE + 1 }, (_, i) => `id-${i}`);
    await assert.rejects(
      () => service.deleteAssets('alice@example.com', { mediaGenerationIds: tooManyIds }),
      (err) => err instanceof FlowApiError && err.statusCode === 400 && err.code === 'LIMIT_EXCEEDED',
    );
    assert.equal(bulkDeleteCalled, false);

    const deleted = await service.deleteAssets('alice@example.com', {
      mediaGenerationIds: ['img-1', 'vid-1'],
      projectId: 'proj-1',
    });
    assert.equal(bulkDeleteCalled, true);
    assert.equal(deleted.deleted, 2);
    assert.equal(repos.assets.get('img-1'), null);
  });

  it('creates, renames, and deletes projects via DashboardPage', async () => {
    const calls = [];
    const service = new AssetsService({
      repos,
      profilePool: createMockProfilePool(),
      snifferFactory: () => ({ attach() {} }),
      dashboardFactory: () => ({
        async createProject(title) {
          calls.push({ op: 'create', title });
          return { projectId: 'proj-new', title: title ?? null, url: 'https://flow.google.com/project/proj-new', rpc: null };
        },
        async renameProject(projectId, title) {
          calls.push({ op: 'rename', projectId, title });
          return { projectId, title, updated: true };
        },
        async deleteProject(projectId) {
          calls.push({ op: 'delete', projectId });
          return { projectId, deleted: true };
        },
      }),
    });

    const created = await service.createProject(undefined, { title: '  Temp Proj  ' });
    assert.equal(created.email, 'alice@example.com');
    assert.equal(created.projectId, 'proj-new');
    assert.equal(created.title, 'Temp Proj');

    const renamed = await service.renameProject('alice@example.com', 'proj-new', { title: 'Renamed Proj' });
    assert.equal(renamed.email, 'alice@example.com');
    assert.equal(renamed.projectId, 'proj-new');
    assert.equal(renamed.title, 'Renamed Proj');
    assert.equal(renamed.updated, true);

    const deleted = await service.deleteProject('alice@example.com', 'proj-new');
    assert.equal(deleted.email, 'alice@example.com');
    assert.equal(deleted.projectId, 'proj-new');
    assert.equal(deleted.deleted, true);

    assert.deepEqual(calls, [
      { op: 'create', title: 'Temp Proj' },
      { op: 'rename', projectId: 'proj-new', title: 'Renamed Proj' },
      { op: 'delete', projectId: 'proj-new' },
    ]);

    await assert.rejects(
      () => service.renameProject('alice@example.com', 'proj-new', { title: '   ' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
    await assert.rejects(
      () => service.deleteProject('alice@example.com', ''),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
  });

  it('downloadProject opens project, saves ZIP under PACKAGE_ROOT mediaDir, and streams when raw=true', async () => {
    const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-proj-dl-'));
    try {
      let openedProjectId = null;
      const service = new AssetsService({
        repos: {
          accounts: { getDefault: () => ({ email: 'alice@example.com' }) },
          assets: {},
        },
        profilePool: { get: () => ({ page: { on() {}, off() {} } }) },
        config: { mediaDir: tmpMediaDir },
        workspaceFactory: () => ({
          openProject: async (pid) => { openedProjectId = pid; },
          downloadProject: async (outPath) => {
            fs.writeFileSync(outPath, Buffer.from('PK\x03\x04test-zip-bytes'));
            return {
              filePath: outPath,
              suggestedFilename: 'demo-project.zip',
              itemCount: 2,
            };
          },
        }),
      });

      const meta = await service.downloadProject('alice@example.com', 'proj-dl-1');
      assert.equal(openedProjectId, 'proj-dl-1');
      assert.equal(meta.email, 'alice@example.com');
      assert.equal(meta.projectId, 'proj-dl-1');
      assert.equal(meta.filename, 'demo-project.zip');
      assert.equal(meta.itemCount, 2);
      assert.equal(meta.sizeBytes, 18);
      assert.equal(fs.existsSync(meta.filePath), true);

      const raw = await service.downloadProject('alice@example.com', 'proj-dl-1', { raw: 'true' });
      assert.equal(raw.contentType, 'application/zip');
      assert.equal(raw.filename, 'demo-project.zip');
      raw.stream.destroy();

      await assert.rejects(
        () => service.downloadProject('alice@example.com', ''),
        (err) => err instanceof FlowApiError && err.statusCode === 400,
      );
    } finally {
      fs.rmSync(tmpMediaDir, { recursive: true, force: true });
    }
  });
});
