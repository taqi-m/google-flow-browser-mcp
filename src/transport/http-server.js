import { Readable } from 'node:stream';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { z, ZodError } from 'zod';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';

const PREFIX = '/v1/google-flow';
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const RegisterAccountSchema = z.object({
  email: z.string().email(),
  userDataDir: z.string().min(1).optional(),
  cdpPort: z.coerce.number().int().positive().optional(),
  headless: z.boolean().optional(),
  chromeExecutablePath: z.string().min(1).optional(),
  extraFlags: z.array(z.string()).optional(),
  checkAuth: z.boolean().optional(),
  spawnIfMissing: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

const CaptchaProvidersSchema = z.record(z.unknown()).default({});

const ResolveHealSchema = z.union([
  z.array(z.record(z.unknown())).min(1),
  z.object({
    rejected: z.literal(true),
    reason: z.string().optional(),
  }),
  z.object({
    strategies: z.array(z.record(z.unknown())).min(1),
  }),
  z.object({
    type: z.string().min(1),
  }).passthrough(),
]);

const GenerateImageSchema = z.object({
  prompt: z.string().trim().min(1),
  email: z.string().email().optional(),
  model: z.string().min(1).optional().describe('Image model slug or label (nano-banana-2-lite, nano-banana-2.1, nano-banana-3; alias nano-banana-2)'),
  aspectRatio: z.string().min(1).optional().describe('Aspect ratio (8:1, 4:1, 21:9, 16:9, 3:2, 4:3, 5:4, 1:8, 1:4, 9:16, 2:3, 3:4, 4:5, 1:1, or auto/landscape/portrait)'),
  ratio: z.string().min(1).optional().describe('Alias for aspectRatio'),
  count: z.coerce.number().int().min(1).max(4).optional(),
  resolution: z.enum(['1K', '2K', '1k', '2k']).optional(),
  thinkingLevel: z.enum(['low', 'medium', 'high']).optional(),
  seed: z.coerce.number().int().nonnegative().optional(),
  references: z.array(z.string()).optional(),
  characters: z.array(z.string()).optional(),
  replyUrl: z.string().url().optional(),
  replyRef: z.string().optional(),
}).passthrough();

const UpscaleImageSchema = z.object({
  mediaGenerationId: z.string().trim().min(1),
  resolution: z.enum(['2K', '4K', '2k', '4k']).optional(),
  email: z.string().email().optional(),
  projectId: z.string().optional(),
}).passthrough();

const GenerateVideoSchema = z.object({
  prompt: z.string().trim().min(1),
  email: z.string().email().optional(),
  model: z.string().min(1).optional(),
  aspectRatio: z.string().min(1).optional(),
  ratio: z.string().min(1).optional(),
  resolution: z.string().min(1).optional(),
  duration: z.union([z.string(), z.number()]).optional(),
  count: z.coerce.number().int().min(1).max(4).optional(),
  startImage: z.string().optional(),
  endImage: z.string().optional(),
  referenceVideo_1: z.string().optional(),
  replyUrl: z.string().url().optional(),
  replyRef: z.string().optional(),
}).passthrough();

const ExtendVideoSchema = z.object({
  mediaGenerationId: z.string().trim().min(1),
  prompt: z.string().trim().min(1).optional(),
  duration: z.union([z.string(), z.number()]).optional(),
  email: z.string().email().optional(),
  replyUrl: z.string().url().optional(),
  replyRef: z.string().optional(),
}).passthrough();

const UpscaleVideoSchema = z.object({
  mediaGenerationId: z.string().trim().min(1),
  resolution: z.string().min(1).optional(),
  email: z.string().email().optional(),
  replyUrl: z.string().url().optional(),
  replyRef: z.string().optional(),
}).passthrough();

const UploadAssetJsonSchema = z.object({
  filePath: z.string().min(1).optional(),
  base64: z.string().min(1).optional(),
  url: z.string().url().optional(),
  contentType: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  timeoutMs: z.coerce.number().int().positive().optional(),
}).refine(
  (data) => Boolean(data.filePath || data.base64 || data.url),
  { message: 'Upload requires filePath, base64, or url' },
);

const DeleteAssetsSchema = z.object({
  mediaGenerationIds: z.array(z.string().trim().min(1)).min(1).max(100),
  projectId: z.string().optional(),
});

const CreateProjectSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});

const RenameProjectSchema = z.object({
  title: z.string().trim().min(1).max(200),
});

const CreateCharacterSchema = z.object({
  email: z.string().email().optional(),
  name: z.string().trim().min(1),
  images: z.array(z.string().trim().min(1)).min(1).max(2),
  voiceRef: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});

const CreateVoiceSchema = z.object({
  email: z.string().email().optional(),
  name: z.string().trim().min(1),
  preset: z.string().trim().min(1),
  instructions: z.string().nullable().optional(),
});

const ImageDefaultsSchema = z.object({
  model: z.string().min(1).optional().describe('Image model slug or label (nano-banana-2-lite, nano-banana-2.1, nano-banana-3)'),
  aspectRatio: z.string().min(1).optional().describe('Aspect ratio (8:1, 4:1, 21:9, 16:9, 3:2, 4:3, 5:4, 1:8, 1:4, 9:16, 2:3, 3:4, 4:5, 1:1)'),
  ratio: z.string().min(1).optional(),
  count: z.coerce.number().int().min(1).max(4).optional(),
  thinkingLevel: z.enum(['low', 'medium', 'high']).optional(),
  resolution: z.enum(['1K', '2K', '1k', '2k']).optional(),
}).passthrough();

const UpdateAgentSettingsSchema = z.object({
  email: z.string().email().optional(),
  projectId: z.string().optional(),
  approval: z.enum(['ask', 'auto']).optional(),
  instructions: z.array(z.string()).max(3).optional(),
  imageDefaults: ImageDefaultsSchema.optional(),
  videoDefaults: z.record(z.unknown()).optional(),
  syncToBrowser: z.boolean().optional(),
});

const CreateAgentChatSchema = z.object({
  email: z.string().email().optional(),
  projectId: z.string().optional(),
  chatId: z.string().optional(),
  title: z.string().max(200).optional(),
  prompt: z.string().optional(),
  approval: z.enum(['ask', 'auto']).optional(),
}).passthrough();

const SendAgentMessageSchema = z.object({
  prompt: z.string().trim().min(1).optional(),
  message: z.string().trim().min(1).optional(),
}).passthrough().refine(
  (data) => Boolean(data.prompt || data.message),
  { message: 'prompt or message is required' },
);

const AnswerApprovalSchema = z.object({
  decision: z.enum(['approve', 'always', 'reject']),
});

const RenameChatSchema = z.object({
  title: z.string().trim().min(1).max(200),
});

function parseBody(schema, input) {
  const result = schema.safeParse(input ?? {});
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const detailMsg = firstIssue
      ? `${firstIssue.path.join('.') || 'body'}: ${firstIssue.message}`
      : 'Validation failed';
    throw new FlowApiError(
      'VALIDATION_ERROR',
      detailMsg,
      HTTP_STATUS.BAD_REQUEST,
      { issues: result.error.issues },
    );
  }
  return result.data;
}

function parseOptionalBool(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value).trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

function toNodeReadable(stream) {
  if (!stream) {
    return stream;
  }
  if (typeof stream.pipe === 'function') {
    return stream;
  }
  if (typeof Readable.fromWeb === 'function') {
    return Readable.fromWeb(stream);
  }
  return stream;
}

function sendExcludedStub(_req, reply) {
  return reply.code(HTTP_STATUS.NOT_IMPLEMENTED).send({
    error: 'Endpoint excluded in local build',
    code: 'NOT_IMPLEMENTED',
  });
}

function assertService(services, key) {
  if (!services?.[key]) {
    throw new FlowApiError(
      'INTERNAL_ERROR',
      `Service "${key}" is not configured`,
      HTTP_STATUS.INTERNAL_ERROR,
    );
  }
  return services[key];
}

function registerAccountRoutes(app, services) {
  app.get(`${PREFIX}/accounts`, async () => {
    return assertService(services, 'accounts').listAccounts();
  });

  app.post(`${PREFIX}/accounts`, async (req, reply) => {
    const body = parseBody(RegisterAccountSchema, req.body);
    const created = await assertService(services, 'accounts').registerAccount(body);
    return reply.code(201).send(created);
  });

  app.get(`${PREFIX}/accounts/captcha-providers`, async () => {
    return assertService(services, 'accounts').getCaptchaProviders();
  });

  app.post(`${PREFIX}/accounts/captcha-providers`, async (req) => {
    const body = parseBody(CaptchaProvidersSchema, req.body);
    return assertService(services, 'accounts').setCaptchaProviders(body);
  });

  app.get(`${PREFIX}/accounts/captcha-stats`, async (req) => {
    return assertService(services, 'accounts').getCaptchaStats(req.query ?? {});
  });

  app.get(`${PREFIX}/accounts/:email`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'accounts').getAccount(req.params.email, {
      refresh: parseOptionalBool(query.refresh),
      wait: parseOptionalBool(query.wait),
      timeoutMs: query.timeoutMs !== undefined ? Number(query.timeoutMs) : undefined,
    });
  });

  app.delete(`${PREFIX}/accounts/:email`, async (req) => {
    return assertService(services, 'accounts').deleteAccount(req.params.email);
  });
}

function registerJobsAndHealerRoutes(app, services) {
  app.get(`${PREFIX}/jobs`, async (req) => {
    return assertService(services, 'jobs').listJobs(req.query ?? {});
  });

  app.get(`${PREFIX}/jobs/:jobid`, async (req) => {
    return assertService(services, 'jobs').getJob(req.params.jobid);
  });

  app.get(`${PREFIX}/healer/pending`, async () => {
    return assertService(services, 'jobs').listPendingHeals();
  });

  app.post(`${PREFIX}/healer/:healId`, async (req) => {
    const body = parseBody(ResolveHealSchema, req.body);
    return assertService(services, 'jobs').resolveHeal(req.params.healId, body);
  });
}

function registerMediaRoutes(app, services) {
  app.post(`${PREFIX}/images`, async (req, reply) => {
    const body = parseBody(GenerateImageSchema, req.body);
    const result = await assertService(services, 'images').generateImage(body);
    return reply.code(result?.statusCode ?? 201).send(result?.body ?? result);
  });

  app.post(`${PREFIX}/images/upscale`, async (req, reply) => {
    const body = parseBody(UpscaleImageSchema, req.body);
    const result = await assertService(services, 'images').upscaleImage(body);
    return reply.code(result?.statusCode ?? 200).send(result?.body ?? result);
  });

  app.post(`${PREFIX}/videos`, async (req, reply) => {
    const body = parseBody(GenerateVideoSchema, req.body);
    const result = await assertService(services, 'videos').generateVideo(body);
    return reply.code(result?.statusCode ?? 201).send(result?.body ?? result);
  });

  app.post(`${PREFIX}/videos/extend`, async (req, reply) => {
    const body = parseBody(ExtendVideoSchema, req.body);
    const result = await assertService(services, 'videos').extendVideo(body);
    return reply.code(result?.statusCode ?? 201).send(result?.body ?? result);
  });

  app.post(`${PREFIX}/videos/upscale`, async (req, reply) => {
    const body = parseBody(UpscaleVideoSchema, req.body);
    const result = await assertService(services, 'videos').upscaleVideo(body);
    return reply.code(result?.statusCode ?? 201).send(result?.body ?? result);
  });

  app.post(`${PREFIX}/videos/concatenate`, sendExcludedStub);
  app.post(`${PREFIX}/videos/gif`, sendExcludedStub);
}

function registerAssetRoutes(app, services) {
  app.post(`${PREFIX}/assets/:email`, async (req, reply) => {
    const assetsService = assertService(services, 'assets');
    if (req.isMultipart()) {
      const part = await req.file();
      if (!part) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          'Multipart file field is required',
          HTTP_STATUS.BAD_REQUEST,
        );
      }
      const buffer = await part.toBuffer();
      const projectId = req.query?.projectId ?? part.fields?.projectId?.value;
      const uploaded = await assetsService.uploadAsset(req.params.email, {
        buffer,
        contentType: part.mimetype,
        projectId,
      });
      return reply.code(201).send(uploaded);
    }

    const body = parseBody(UploadAssetJsonSchema, req.body);
    const uploaded = await assetsService.uploadAsset(req.params.email, body);
    return reply.code(201).send(uploaded);
  });

  app.get(`${PREFIX}/assets/projects/:email`, async (req) => {
    return assertService(services, 'assets').listProjects(req.params.email, req.query ?? {});
  });

  app.post(`${PREFIX}/assets/projects/:email`, async (req, reply) => {
    const body = parseBody(CreateProjectSchema, req.body);
    const created = await assertService(services, 'assets').createProject(req.params.email, body);
    return reply.code(201).send(created);
  });

  app.patch(`${PREFIX}/assets/projects/:email/:projectId`, async (req) => {
    const body = parseBody(RenameProjectSchema, req.body);
    return assertService(services, 'assets').renameProject(req.params.email, req.params.projectId, body);
  });

  app.delete(`${PREFIX}/assets/projects/:email/:projectId`, async (req) => {
    return assertService(services, 'assets').deleteProject(req.params.email, req.params.projectId);
  });

  app.get(`${PREFIX}/assets/projects/:email/:projectId/download`, async (req, reply) => {
    const result = await assertService(services, 'assets').downloadProject(
      req.params.email,
      req.params.projectId,
      req.query ?? {},
    );
    if (result?.stream) {
      reply.header('Content-Type', result.contentType || 'application/zip');
      if (result.filename) {
        reply.header('Content-Disposition', `inline; filename="${result.filename}"`);
      }
      return reply.code(200).send(toNodeReadable(result.stream));
    }
    return result;
  });

  const handleAssetOrList = async (param, req, reply) => {
    if (typeof param === 'string' && param.includes('@')) {
      return assertService(services, 'assets').listMedia(param, req.query ?? {});
    }
    const result = await assertService(services, 'assets').getAsset(
      param,
      req.query ?? {},
    );
    if (result?.stream) {
      reply.header('Content-Type', result.contentType || 'video/mp4');
      if (result.filename) {
        reply.header('Content-Disposition', `inline; filename="${result.filename}"`);
      }
      return reply.code(200).send(toNodeReadable(result.stream));
    }
    return result;
  };

  app.get(`${PREFIX}/assets/media/:mediaGenerationId`, async (req, reply) => {
    return handleAssetOrList(req.params.mediaGenerationId, req, reply);
  });

  app.get(`${PREFIX}/assets/:email`, async (req, reply) => {
    return handleAssetOrList(req.params.email, req, reply);
  });

  app.delete(`${PREFIX}/assets/:email`, async (req) => {
    const body = parseBody(DeleteAssetsSchema, req.body);
    return assertService(services, 'assets').deleteAssets(req.params.email, body);
  });
}

function registerCharactersAndVoicesRoutes(app, services) {
  app.get(`${PREFIX}/characters`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'characters').listCharacters(query.email, query);
  });

  app.post(`${PREFIX}/characters`, async (req, reply) => {
    const body = parseBody(CreateCharacterSchema, req.body);
    const created = await assertService(services, 'characters').createCharacter(body.email, body);
    return reply.code(201).send(created);
  });

  app.get(`${PREFIX}/characters/:ref`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'characters').getCharacter(query.email, req.params.ref, query);
  });

  app.delete(`${PREFIX}/characters/:ref`, async (req) => {
    const email = req.query?.email ?? req.body?.email;
    return assertService(services, 'characters').deleteCharacter(email, req.params.ref);
  });

  app.get(`${PREFIX}/voices`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'voices').listVoices(query.email, query);
  });

  app.post(`${PREFIX}/voices`, async (req, reply) => {
    const body = parseBody(CreateVoiceSchema, req.body);
    const created = await assertService(services, 'voices').createVoice(body.email, body);
    return reply.code(201).send(created);
  });

  app.get(`${PREFIX}/voices/:ref`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'voices').getVoice(query.email, req.params.ref, query);
  });

  app.delete(`${PREFIX}/voices/:ref`, async (req) => {
    const email = req.query?.email ?? req.body?.email;
    return assertService(services, 'voices').deleteVoice(email, req.params.ref);
  });
}

function registerAgentRoutes(app, services) {
  app.get(`${PREFIX}/agent/settings`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'agent').getSettings(query.email, query.projectId);
  });

  const handleUpdateSettings = async (req) => {
    const body = parseBody(UpdateAgentSettingsSchema, req.body);
    return assertService(services, 'agent').updateSettings(
      body.email,
      body.projectId,
      body,
      { syncToBrowser: body.syncToBrowser },
    );
  };

  app.patch(`${PREFIX}/agent/settings`, handleUpdateSettings);
  app.put(`${PREFIX}/agent/settings`, handleUpdateSettings);

  app.post(`${PREFIX}/agent/chats`, async (req, reply) => {
    const body = parseBody(CreateAgentChatSchema, req.body);
    const created = await assertService(services, 'agent').createChat(body);
    return reply.code(created?.statusCode ?? 202).send(created);
  });

  app.get(`${PREFIX}/agent/chats`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'agent').listChats(query.email, query.projectId, query);
  });

  app.get(`${PREFIX}/agent/chats/:chatId`, async (req) => {
    const query = req.query ?? {};
    return assertService(services, 'agent').getChat(req.params.chatId, {
      wait: parseOptionalBool(query.wait),
      after: query.after,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
      media: parseOptionalBool(query.media),
    });
  });

  app.get(`${PREFIX}/agent/chats/:chatId/stream`, async (req, reply) => {
    const agentService = assertService(services, 'agent');
    await agentService.getChat(req.params.chatId, { wait: false, media: false });

    const afterRaw = req.query?.after ?? req.headers['last-event-id'] ?? 0;
    const after = Number(afterRaw);
    const controller = new AbortController();
    req.raw.on('close', () => controller.abort());

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    try {
      for await (const frame of agentService.streamChat(
        req.params.chatId,
        Number.isFinite(after) ? after : 0,
        { signal: controller.signal },
      )) {
        if (controller.signal.aborted) {
          break;
        }
        const chunk = `id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
        reply.raw.write(chunk);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const errPayload = JSON.stringify({
          error: err?.message ?? 'Stream failed',
          code: err?.code ?? 'INTERNAL_ERROR',
        });
        reply.raw.write(`event: error\ndata: ${errPayload}\n\n`);
      }
    } finally {
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  });

  app.post(`${PREFIX}/agent/chats/:chatId/messages`, async (req, reply) => {
    const body = parseBody(SendAgentMessageSchema, req.body);
    const result = await assertService(services, 'agent').sendMessage(req.params.chatId, body);
    return reply.code(result?.statusCode ?? 202).send(result);
  });

  app.post(`${PREFIX}/agent/chats/:chatId/approval`, async (req) => {
    const body = parseBody(AnswerApprovalSchema, req.body);
    return assertService(services, 'agent').answerApproval(req.params.chatId, body.decision);
  });

  app.patch(`${PREFIX}/agent/chats/:chatId`, async (req) => {
    const body = parseBody(RenameChatSchema, req.body);
    return assertService(services, 'agent').renameChat(req.params.chatId, body.title);
  });

  app.delete(`${PREFIX}/agent/chats/:chatId`, async (req) => {
    return assertService(services, 'agent').deleteChat(req.params.chatId);
  });
}

/**
 * Create and configure the Fastify HTTP server with all REST routes and error handling.
 * Returns the un-listened Fastify instance so callers can mount MCP or call `.listen()`.
 *
 * @param {object} services - Domain service instances (`accounts`, `jobs`, `images`, `videos`, `assets`, `characters`, `voices`, `agent`).
 * @param {object} [options={}] - Optional Fastify server options.
 * @returns {import('fastify').FastifyInstance}
 */
export function createHttpServer(services = {}, options = {}) {
  const app = Fastify({
    logger: options.logger ?? false,
    ...(options.fastifyOptions ?? {}),
  });

  app.register(multipart, {
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
    },
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(HTTP_STATUS.BAD_REQUEST).send({
        error: err.message,
        code: 'VALIDATION_ERROR',
        issues: err.issues,
      });
    }

    const status = err.statusCode || HTTP_STATUS.INTERNAL_ERROR;
    return reply.code(status).send({
      error: err.message,
      code: err.code || 'INTERNAL_ERROR',
      ...(err.details || {}),
    });
  });

  registerAccountRoutes(app, services);
  registerJobsAndHealerRoutes(app, services);
  registerMediaRoutes(app, services);
  registerAssetRoutes(app, services);
  registerCharactersAndVoicesRoutes(app, services);
  registerAgentRoutes(app, services);

  return app;
}
