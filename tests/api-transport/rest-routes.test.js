import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHttpServer } from '../../src/transport/http-server.js';
import { FlowApiError, HTTP_STATUS } from '../../src/state/errors.js';

function createMockServices() {
  return {
    accounts: {
      listAccounts: () => ({
        'user@example.com': {
          health: 'OK',
          backend: 'flow',
          status: 'OK',
          tier: 'pro',
          credits: 1000,
        },
      }),
      registerAccount: async (body) => ({
        email: body.email,
        health: 'OK',
        backend: 'flow',
        attached: true,
      }),
      getCaptchaProviders: () => ({
        mode: 'native-browser',
        providers: ['native-browser'],
        freeCaptchaCredits: 300,
      }),
      setCaptchaProviders: () => ({
        mode: 'native-browser',
        providers: ['native-browser'],
      }),
      getCaptchaStats: (query) => ({
        mode: 'native-browser',
        date: query.date ?? '2026-12-08',
        total: 0,
      }),
      getAccount: async (email) => ({
        email,
        health: 'OK',
        backend: 'flow',
        credits: { credits: 1000, userPaygateTier: 'pro' },
        models: { enabledModels: ['nano-banana-2'] },
      }),
      deleteAccount: async (email) => ({ deleted: true, email }),
    },
    jobs: {
      listJobs: () => ({
        queueDepth: 0,
        activeEmails: [],
        activeJobs: [],
        pendingHeals: [],
        jobs: [],
      }),
      getJob: (jobid) => ({
        jobid,
        status: 'completed',
        response: { media: [] },
      }),
      listPendingHeals: () => ([
        {
          healId: 'heal-1',
          key: 'composer.promptInput',
          status: 'pending',
        },
      ]),
      resolveHeal: (healId, payload) => ({
        healId,
        status: payload?.rejected ? 'rejected' : 'resolved',
      }),
    },
    images: {
      generateImage: async (body) => ({
        statusCode: 201,
        body: {
          jobid: 'job-img-1',
          status: 'created',
          type: 'image',
          prompt: body.prompt,
        },
      }),
      upscaleImage: async (body) => ({
        statusCode: 200,
        body: {
          mediaGenerationId: body.mediaGenerationId,
          resolution: body.resolution ?? '2K',
          mode: 'ui-card',
        },
      }),
    },
    videos: {
      generateVideo: async (body) => ({
        statusCode: 201,
        body: {
          jobid: 'job-vid-1',
          status: 'created',
          type: 'video',
          prompt: body.prompt,
        },
      }),
      extendVideo: async (body) => ({
        statusCode: 201,
        body: {
          jobid: 'job-ext-1',
          status: 'created',
          type: 'video',
          mediaGenerationId: body.mediaGenerationId,
        },
      }),
      upscaleVideo: async (body) => ({
        statusCode: 201,
        body: {
          jobid: 'job-ups-1',
          status: 'created',
          type: 'video',
          mediaGenerationId: body.mediaGenerationId,
          resolution: body.resolution ?? '1080p',
        },
      }),
    },
    assets: {
      uploadAsset: async (email, input) => ({
        media: { name: 'asset-1', projectId: input.projectId ?? null, mediaType: 'IMAGE' },
        mediaGenerationId: { mediaGenerationId: 'asset-1' },
        email,
        byteLength: input.buffer ? input.buffer.byteLength : undefined,
      }),
      listProjects: async (email) => ({
        email,
        projects: [{ projectId: 'proj-1', title: 'Demo' }],
      }),
      createProject: async (email, body) => ({
        email,
        projectId: 'proj-created',
        title: body.title ?? null,
        url: 'https://flow.google.com/project/proj-created',
      }),
      renameProject: async (email, projectId, body) => ({
        email,
        projectId,
        title: body.title,
        updated: true,
      }),
      deleteProject: async (email, projectId) => ({
        email,
        projectId,
        deleted: true,
      }),
      downloadProject: async (email, projectId, query) => {
        if (query?.raw === 'true' || query?.raw === '1') {
          return {
            contentType: 'application/zip',
            filename: `${projectId}.zip`,
            stream: Readable.from([Buffer.from('PK\x03\x04fake-zip')]),
          };
        }
        return {
          email,
          projectId,
          filePath: `data/media/${projectId}.zip`,
          filename: `${projectId}.zip`,
          sizeBytes: 128,
          itemCount: 3,
        };
      },
      getAsset: async (mediaGenerationId, query) => {
        if (query.raw === 'true' || query.raw === '1') {
          return {
            mediaGenerationId,
            contentType: 'video/mp4',
            filename: `${mediaGenerationId}.mp4`,
            stream: Readable.from([Buffer.from('fake-mp4-bytes')]),
          };
        }
        return {
          mediaGenerationId,
          url: `https://example.com/${mediaGenerationId}.png`,
        };
      },
      listMedia: async (email, query) => ({
        email,
        projectId: query.projectId ?? null,
        count: 1,
        likelyUploads: 0,
        media: [{ mediaGenerationId: 'asset-1', mediaType: 'IMAGE' }],
      }),
      deleteAssets: async (email, body) => ({
        deleted: body.mediaGenerationIds.length,
        email,
      }),
    },
    characters: {
      listCharacters: async () => [{ ref: 'char_hero', name: 'Hero', voiceRef: 'Aoede' }],
      createCharacter: async (_email, body) => ({
        ref: 'char_new',
        name: body.name,
        images: body.images,
        voiceRef: body.voiceRef ?? null,
      }),
      getCharacter: async (_email, ref) => ({
        ref,
        name: 'Hero',
        previewUrls: ['https://example.com/p1.png'],
        audioUrl: 'https://example.com/v.wav',
      }),
      deleteCharacter: async (_email, ref) => ({ ref, deleted: true }),
    },
    voices: {
      listVoices: async () => [{ ref: 'Aoede', name: 'Aoede', source: 'system' }],
      createVoice: async (_email, body) => ({
        ref: 'voice_custom_1',
        name: body.name,
        preset: body.preset,
        source: 'custom',
      }),
      getVoice: async (_email, ref) => ({
        ref,
        source: 'system',
        audioUrl: 'https://example.com/aoede.wav',
      }),
      deleteVoice: async (_email, ref) => ({ ref, deleted: true }),
    },
    agent: {
      getSettings: async (email = 'user@example.com', projectId = 'default') => ({
        email,
        projectId,
        approval: 'ask',
        instructions: [],
      }),
      updateSettings: async (email = 'user@example.com', projectId = 'default', patch) => ({
        email,
        projectId,
        approval: patch.approval ?? 'ask',
        instructions: patch.instructions ?? [],
      }),
      createChat: async (body) => ({
        statusCode: 202,
        chatId: body.chatId ?? 'chat-1',
        status: 'running',
      }),
      listChats: async () => [{ chatId: 'chat-1', title: 'Test Chat', status: 'idle' }],
      getChat: async (chatId) => ({
        chatId,
        status: 'idle',
        turns: [],
        toolCalls: [],
        media: [],
        lastEventId: 2,
      }),
      async *streamChat(_chatId, after) {
        const events = [
          { id: 1, event: 'message', data: { role: 'user', text: 'hi' } },
          { id: 2, event: 'turn_end', data: { reason: 'completed' } },
        ];
        for (const ev of events) {
          if (ev.id > after) {
            yield ev;
          }
        }
      },
      sendMessage: async (chatId) => ({
        statusCode: 202,
        chatId,
        status: 'running',
      }),
      answerApproval: async (chatId, decision) => ({
        chatId,
        decision,
        answered: true,
        status: decision === 'reject' ? 'idle' : 'running',
      }),
      renameChat: async (chatId, title) => ({ chatId, title }),
      deleteChat: async (chatId) => ({ chatId, deleted: true }),
    },
  };
}

describe('HTTP server REST routes contract', () => {
  it('returns an un-listened Fastify instance and requires no auth headers', async () => {
    const app = createHttpServer(createMockServices());
    assert.equal(app.server.listening, false);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/accounts',
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body['user@example.com'].health, 'OK');
    await app.close();
  });

  it('mounts all 7 account and captcha routes', async () => {
    const app = createHttpServer(createMockServices());

    const postAcc = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/accounts',
      payload: { email: 'new@example.com', cdpPort: 9223 },
    });
    assert.equal(postAcc.statusCode, 201);
    assert.equal(postAcc.json().email, 'new@example.com');

    const getProviders = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/accounts/captcha-providers',
    });
    assert.equal(getProviders.statusCode, 200);
    assert.equal(getProviders.json().mode, 'native-browser');

    const postProviders = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/accounts/captcha-providers',
      payload: { mode: 'native-browser' },
    });
    assert.equal(postProviders.statusCode, 200);

    const getStats = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/accounts/captcha-stats?date=2026-12-08',
    });
    assert.equal(getStats.statusCode, 200);
    assert.equal(getStats.json().date, '2026-12-08');

    const getOne = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/accounts/user@example.com?refresh=true',
    });
    assert.equal(getOne.statusCode, 200);
    assert.equal(getOne.json().credits.credits, 1000);

    const delOne = await app.inject({
      method: 'DELETE',
      url: '/v1/google-flow/accounts/user@example.com',
    });
    assert.equal(delOne.statusCode, 200);
    assert.equal(delOne.json().deleted, true);

    await app.close();
  });

  it('mounts jobs and healer routes', async () => {
    const app = createHttpServer(createMockServices());

    const jobsRes = await app.inject({ method: 'GET', url: '/v1/google-flow/jobs' });
    assert.equal(jobsRes.statusCode, 200);
    assert.ok(Array.isArray(jobsRes.json().jobs));

    const jobRes = await app.inject({ method: 'GET', url: '/v1/google-flow/jobs/job-1' });
    assert.equal(jobRes.statusCode, 200);
    assert.equal(jobRes.json().jobid, 'job-1');

    const pendingRes = await app.inject({ method: 'GET', url: '/v1/google-flow/healer/pending' });
    assert.equal(pendingRes.statusCode, 200);
    assert.equal(pendingRes.json()[0].healId, 'heal-1');

    const resolveRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/healer/heal-1',
      payload: { strategies: [{ type: 'role', role: 'textbox', name: 'Prompt' }] },
    });
    assert.equal(resolveRes.statusCode, 200);
    assert.equal(resolveRes.json().status, 'resolved');

    await app.close();
  });

  it('mounts image and video routes including 501 excluded stubs', async () => {
    const app = createHttpServer(createMockServices());

    const imgRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/images',
      payload: { prompt: 'A sunset over mountains', count: 2 },
    });
    assert.equal(imgRes.statusCode, 201);
    assert.equal(imgRes.json().jobid, 'job-img-1');

    const imgUpscaleRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/images/upscale',
      payload: { mediaGenerationId: 'img-1', resolution: '4K' },
    });
    assert.equal(imgUpscaleRes.statusCode, 200);
    assert.equal(imgUpscaleRes.json().resolution, '4K');

    const vidRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/videos',
      payload: { prompt: 'Ocean waves', duration: '8s' },
    });
    assert.equal(vidRes.statusCode, 201);
    assert.equal(vidRes.json().jobid, 'job-vid-1');

    const extRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/videos/extend',
      payload: { mediaGenerationId: 'vid-1', prompt: 'Continue panning' },
    });
    assert.equal(extRes.statusCode, 201);
    assert.equal(extRes.json().jobid, 'job-ext-1');

    const vidUpscaleRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/videos/upscale',
      payload: { mediaGenerationId: 'vid-1', resolution: '1080p' },
    });
    assert.equal(vidUpscaleRes.statusCode, 201);
    assert.equal(vidUpscaleRes.json().resolution, '1080p');

    const concatRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/videos/concatenate',
      payload: { mediaGenerationIds: ['vid-1', 'vid-2'] },
    });
    assert.equal(concatRes.statusCode, 501);
    assert.equal(concatRes.json().error, 'Endpoint excluded in local build');

    const gifRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/videos/gif',
      payload: { mediaGenerationId: 'vid-1' },
    });
    assert.equal(gifRes.statusCode, 501);
    assert.equal(gifRes.json().error, 'Endpoint excluded in local build');

    await app.close();
  });

  it('mounts all 5 asset routes including multipart upload and raw video streaming', async () => {
    const app = createHttpServer(createMockServices());

    const boundary = '----FlowTestBoundary12345';
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="test.png"',
      'Content-Type: image/png',
      '',
      'PNGDATA',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const uploadMultipart = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/assets/user@example.com?projectId=proj-1',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: multipartBody,
    });
    assert.equal(uploadMultipart.statusCode, 201);
    assert.equal(uploadMultipart.json().mediaGenerationId.mediaGenerationId, 'asset-1');

    const uploadJson = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/assets/user@example.com',
      payload: { base64: 'ZmFrZQ==', contentType: 'image/png' },
    });
    assert.equal(uploadJson.statusCode, 201);

    const projectsRes = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/projects/user@example.com',
    });
    assert.equal(projectsRes.statusCode, 200);
    assert.equal(projectsRes.json().projects[0].projectId, 'proj-1');

    const createProjRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/assets/projects/user@example.com',
      payload: { title: 'New Project' },
    });
    assert.equal(createProjRes.statusCode, 201);
    assert.equal(createProjRes.json().projectId, 'proj-created');
    assert.equal(createProjRes.json().title, 'New Project');

    const renameProjRes = await app.inject({
      method: 'PATCH',
      url: '/v1/google-flow/assets/projects/user@example.com/proj-created',
      payload: { title: 'Renamed Project' },
    });
    assert.equal(renameProjRes.statusCode, 200);
    assert.equal(renameProjRes.json().title, 'Renamed Project');
    assert.equal(renameProjRes.json().updated, true);

    const deleteProjRes = await app.inject({
      method: 'DELETE',
      url: '/v1/google-flow/assets/projects/user@example.com/proj-created',
    });
    assert.equal(deleteProjRes.statusCode, 200);
    assert.equal(deleteProjRes.json().deleted, true);

    const downloadProjJson = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/projects/user@example.com/proj-1/download',
    });
    assert.equal(downloadProjJson.statusCode, 200);
    assert.equal(downloadProjJson.json().projectId, 'proj-1');
    assert.equal(downloadProjJson.json().itemCount, 3);

    const downloadProjRaw = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/projects/user@example.com/proj-1/download?raw=true',
    });
    assert.equal(downloadProjRaw.statusCode, 200);
    assert.equal(downloadProjRaw.headers['content-type'], 'application/zip');
    assert.equal(downloadProjRaw.headers['content-disposition'], 'inline; filename="proj-1.zip"');

    const mediaJson = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/media/asset-1',
    });
    assert.equal(mediaJson.statusCode, 200);
    assert.equal(mediaJson.json().url, 'https://example.com/asset-1.png');

    const mediaRaw = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/media/vid-1?raw=true',
    });
    assert.equal(mediaRaw.statusCode, 200);
    assert.equal(mediaRaw.headers['content-type'], 'video/mp4');
    assert.equal(mediaRaw.body, 'fake-mp4-bytes');

    const listMediaRes = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/assets/user@example.com',
    });
    assert.equal(listMediaRes.statusCode, 200);
    assert.equal(listMediaRes.json().count, 1);

    const delMediaRes = await app.inject({
      method: 'DELETE',
      url: '/v1/google-flow/assets/user@example.com',
      payload: { mediaGenerationIds: ['asset-1'] },
    });
    assert.equal(delMediaRes.statusCode, 200);
    assert.equal(delMediaRes.json().deleted, 1);

    await app.close();
  });

  it('mounts characters and voices CRUD routes', async () => {
    const app = createHttpServer(createMockServices());

    const listChars = await app.inject({ method: 'GET', url: '/v1/google-flow/characters' });
    assert.equal(listChars.statusCode, 200);
    assert.equal(listChars.json()[0].ref, 'char_hero');

    const createChar = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/characters',
      payload: { name: 'Sidekick', images: ['img-1'] },
    });
    assert.equal(createChar.statusCode, 201);
    assert.equal(createChar.json().ref, 'char_new');

    const getChar = await app.inject({ method: 'GET', url: '/v1/google-flow/characters/char_hero' });
    assert.equal(getChar.statusCode, 200);
    assert.equal(getChar.json().previewUrls.length, 1);

    const delChar = await app.inject({ method: 'DELETE', url: '/v1/google-flow/characters/char_hero' });
    assert.equal(delChar.statusCode, 200);
    assert.equal(delChar.json().deleted, true);

    const listVoices = await app.inject({ method: 'GET', url: '/v1/google-flow/voices' });
    assert.equal(listVoices.statusCode, 200);
    assert.equal(listVoices.json()[0].ref, 'Aoede');

    const createVoice = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/voices',
      payload: { name: 'Narrator', preset: 'Aoede' },
    });
    assert.equal(createVoice.statusCode, 201);
    assert.equal(createVoice.json().ref, 'voice_custom_1');

    const getVoice = await app.inject({ method: 'GET', url: '/v1/google-flow/voices/Aoede' });
    assert.equal(getVoice.statusCode, 200);
    assert.equal(getVoice.json().audioUrl, 'https://example.com/aoede.wav');

    const delVoice = await app.inject({ method: 'DELETE', url: '/v1/google-flow/voices/voice_custom_1' });
    assert.equal(delVoice.statusCode, 200);
    assert.equal(delVoice.json().deleted, true);

    await app.close();
  });

  it('mounts all 10 agent routes including SSE stream replay', async () => {
    const app = createHttpServer(createMockServices());

    const getSettings = await app.inject({ method: 'GET', url: '/v1/google-flow/agent/settings' });
    assert.equal(getSettings.statusCode, 200);
    assert.equal(getSettings.json().approval, 'ask');

    const patchSettings = await app.inject({
      method: 'PATCH',
      url: '/v1/google-flow/agent/settings',
      payload: { approval: 'auto', instructions: ['Be concise'] },
    });
    assert.equal(patchSettings.statusCode, 200);
    assert.equal(patchSettings.json().approval, 'auto');

    const putSettingsNb3 = await app.inject({
      method: 'PUT',
      url: '/v1/google-flow/agent/settings',
      payload: {
        imageDefaults: { model: 'nano-banana-3', resolution: '2K' },
      },
    });
    assert.equal(putSettingsNb3.statusCode, 200);

    const createChat = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/agent/chats',
      payload: { prompt: 'Make a poster' },
    });
    assert.equal(createChat.statusCode, 202);
    assert.equal(createChat.json().chatId, 'chat-1');

    const listChats = await app.inject({ method: 'GET', url: '/v1/google-flow/agent/chats' });
    assert.equal(listChats.statusCode, 200);
    assert.equal(listChats.json().length, 1);

    const getChat = await app.inject({ method: 'GET', url: '/v1/google-flow/agent/chats/chat-1' });
    assert.equal(getChat.statusCode, 200);
    assert.equal(getChat.json().lastEventId, 2);

    const sseRes = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/agent/chats/chat-1/stream?after=1',
    });
    assert.equal(sseRes.statusCode, 200);
    assert.match(sseRes.headers['content-type'], /text\/event-stream/);
    assert.ok(sseRes.body.includes('id: 2'));
    assert.ok(sseRes.body.includes('event: turn_end'));
    assert.ok(!sseRes.body.includes('id: 1'));

    const sendMsg = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/agent/chats/chat-1/messages',
      payload: { prompt: 'Add neon lighting' },
    });
    assert.equal(sendMsg.statusCode, 202);

    const approveRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/agent/chats/chat-1/approval',
      payload: { decision: 'approve' },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.json().decision, 'approve');

    const renameRes = await app.inject({
      method: 'PATCH',
      url: '/v1/google-flow/agent/chats/chat-1',
      payload: { title: 'Renamed Chat' },
    });
    assert.equal(renameRes.statusCode, 200);
    assert.equal(renameRes.json().title, 'Renamed Chat');

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: '/v1/google-flow/agent/chats/chat-1',
    });
    assert.equal(deleteRes.statusCode, 200);
    assert.equal(deleteRes.json().deleted, true);

    await app.close();
  });

  it('returns 400 with Zod validation details on invalid payloads and formats FlowApiError', async () => {
    const services = createMockServices();
    services.jobs.getJob = () => {
      throw new FlowApiError('JOB_NOT_FOUND', 'Job not found: missing', HTTP_STATUS.NOT_FOUND, {
        jobid: 'missing',
      });
    };
    const app = createHttpServer(services);

    const badAccount = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/accounts',
      payload: { email: 'not-an-email' },
    });
    assert.equal(badAccount.statusCode, 400);
    assert.equal(badAccount.json().code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(badAccount.json().issues));

    const badImage = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/images',
      payload: { prompt: '' },
    });
    assert.equal(badImage.statusCode, 400);
    assert.equal(badImage.json().code, 'VALIDATION_ERROR');

    const badChar = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/characters',
      payload: { name: 'TooMany', images: ['1', '2', '3'] },
    });
    assert.equal(badChar.statusCode, 400);

    const badInstructions = await app.inject({
      method: 'PATCH',
      url: '/v1/google-flow/agent/settings',
      payload: { instructions: ['1', '2', '3', '4'] },
    });
    assert.equal(badInstructions.statusCode, 400);

    const badSettingsResolution = await app.inject({
      method: 'PUT',
      url: '/v1/google-flow/agent/settings',
      payload: { imageDefaults: { model: 'nano-banana-3', resolution: '4K' } },
    });
    assert.equal(badSettingsResolution.statusCode, 400);
    assert.equal(badSettingsResolution.json().code, 'VALIDATION_ERROR');

    const badImageResolution = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/images',
      payload: { prompt: 'A sunset', model: 'nano-banana-3', resolution: '4K' },
    });
    assert.equal(badImageResolution.statusCode, 400);
    assert.equal(badImageResolution.json().code, 'VALIDATION_ERROR');

    const badApproval = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/agent/chats/chat-1/approval',
      payload: { decision: 'maybe' },
    });
    assert.equal(badApproval.statusCode, 400);

    const notFoundJob = await app.inject({
      method: 'GET',
      url: '/v1/google-flow/jobs/missing',
    });
    assert.equal(notFoundJob.statusCode, 404);
    assert.equal(notFoundJob.json().code, 'JOB_NOT_FOUND');
    assert.equal(notFoundJob.json().jobid, 'missing');

    await app.close();
  });
});
