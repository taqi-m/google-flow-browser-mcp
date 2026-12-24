import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';

export const MCP_TOOL_NAMES = Object.freeze([
  'flow_agent_chat',
  'flow_agent_get_chat',
  'flow_agent_answer_approval',
  'flow_agent_list_chats',
  'flow_agent_rename_chat',
  'flow_agent_delete_chat',
  'flow_agent_get_settings',
  'flow_agent_update_settings',
  'flow_list_characters',
  'flow_list_voices',
  'flow_list_assets',
  'flow_upload_image',
  'flow_heal_selector',
  'flow_create_project',
  'flow_rename_project',
  'flow_delete_project',
]);

const CREATE_SERVER_FN = Symbol('createMcpServerClone');

function toToolSuccess(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload ?? null, null, 2),
      },
    ],
  };
}

function toToolError(err) {
  const statusCode = Number.isInteger(err?.statusCode)
    ? err.statusCode
    : HTTP_STATUS.INTERNAL_ERROR;
  const body = {
    error: err?.message ?? 'Internal server error',
    code: err?.code ?? 'INTERNAL_ERROR',
    statusCode,
    ...(err?.details && typeof err.details === 'object' ? err.details : {}),
  };

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(body, null, 2),
      },
    ],
  };
}

async function executeTool(fn) {
  try {
    const result = await fn();
    return toToolSuccess(result);
  } catch (err) {
    return toToolError(err);
  }
}

function resolveService(services, keys, name) {
  for (const key of keys) {
    if (services?.[key]) {
      return services[key];
    }
  }
  throw new FlowApiError(
    'INTERNAL_ERROR',
    `Service "${name}" is not configured`,
    HTTP_STATUS.INTERNAL_ERROR,
  );
}

/**
 * Create an MCP `sampling/createMessage` callback bound to an McpServer instance.
 * Returns null if the connected client does not advertise sampling capability.
 */
export function createSamplingCallback(mcpServer) {
  return async (request) => {
    const underlying = mcpServer?.server;
    if (!underlying || typeof underlying.createMessage !== 'function') {
      return null;
    }
    const clientCaps = typeof underlying.getClientCapabilities === 'function'
      ? underlying.getClientCapabilities()
      : null;
    if (!clientCaps?.sampling) {
      return null;
    }

    try {
      return await underlying.createMessage(request?.params ?? request);
    } catch {
      return null;
    }
  };
}

/**
 * Create the unified Flow MCP server exposing the 16 domain tools and optional
 * `sampling/createMessage` self-healing hook.
 */
export function createMcpServer(services = {}, options = {}) {
  const mcpServer = new McpServer(
    {
      name: options.name ?? 'google-flow-mcp',
      version: options.version ?? '2.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  const agentHealer = services.agentHealer ?? services.healer ?? options.agentHealer ?? null;
  if (
    agentHealer
    && typeof agentHealer.registerSamplingCallback === 'function'
    && options.enableSampling !== false
  ) {
    agentHealer.registerSamplingCallback(createSamplingCallback(mcpServer));
  }

  // 1. flow_agent_chat
  mcpServer.tool(
    'flow_agent_chat',
    'Start a new Flow Agent chat or send a follow-up message in an existing chat.',
    {
      email: z.string().optional().describe('Google Flow account email'),
      chatId: z.string().optional().describe('Existing chat ID to continue; omit to create a new chat'),
      projectId: z.string().optional().describe('Optional Flow project ID'),
      prompt: z.string().min(1).describe('User message or task prompt for the Flow Agent'),
      title: z.string().optional().describe('Optional chat title when creating a new chat'),
      approval: z.enum(['ask', 'auto', 'always_ask']).optional().describe('Tool approval policy'),
      mode: z.string().optional().describe('Optional agent mode'),
      model: z.string().optional().describe('Optional model override (e.g. nano-banana-2-lite, nano-banana-2.1, nano-banana-3)'),
      images: z.array(z.string()).optional().describe('Optional media/reference IDs'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      if (args.chatId) {
        return agentService.sendMessage(args.chatId, {
          prompt: args.prompt,
          images: args.images,
          mode: args.mode,
          model: args.model,
        });
      }
      return agentService.createChat({
        email: args.email,
        projectId: args.projectId,
        prompt: args.prompt,
        title: args.title,
        approval: args.approval,
        mode: args.mode,
        model: args.model,
        images: args.images,
      });
    }),
  );

  // 2. flow_agent_get_chat
  mcpServer.tool(
    'flow_agent_get_chat',
    'Get Flow Agent chat status, transcript events, and optional long-poll wait.',
    {
      chatId: z.string().min(1).describe('Chat ID'),
      media: z.boolean().optional().describe('Include media items in response'),
      limit: z.number().int().positive().optional().describe('Maximum events to return'),
      wait: z.number().int().nonnegative().optional().describe('Long-poll wait duration in ms (max 50000)'),
      after: z.number().int().nonnegative().optional().describe('Return events after this event ID'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.getChat(args.chatId, {
        media: args.media,
        limit: args.limit,
        wait: args.wait,
        after: args.after,
      });
    }),
  );

  // 3. flow_agent_answer_approval
  mcpServer.tool(
    'flow_agent_answer_approval',
    'Approve, always-approve, or reject a pending Flow Agent tool approval request.',
    {
      chatId: z.string().min(1).describe('Chat ID with pending approval'),
      decision: z.enum(['approve', 'always', 'reject']).describe('Approval decision'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.answerApproval(args.chatId, args.decision);
    }),
  );

  // 4. flow_agent_list_chats
  mcpServer.tool(
    'flow_agent_list_chats',
    'List Flow Agent chat threads newest first.',
    {
      email: z.string().optional().describe('Filter by account email'),
      projectId: z.string().optional().describe('Filter by project ID'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.listChats(args.email ?? null, args.projectId ?? null);
    }),
  );

  // 5. flow_agent_rename_chat
  mcpServer.tool(
    'flow_agent_rename_chat',
    'Rename an existing Flow Agent chat thread (max 200 characters).',
    {
      chatId: z.string().min(1).describe('Chat ID'),
      title: z.string().min(1).max(200).describe('New chat title'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.renameChat(args.chatId, args.title);
    }),
  );

  // 6. flow_agent_delete_chat
  mcpServer.tool(
    'flow_agent_delete_chat',
    'Delete a Flow Agent chat thread while keeping project media intact.',
    {
      chatId: z.string().min(1).describe('Chat ID to delete'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.deleteChat(args.chatId);
    }),
  );

  // 7. flow_agent_get_settings
  mcpServer.tool(
    'flow_agent_get_settings',
    'Get Flow Agent settings (approval mode, custom instructions, model defaults).',
    {
      email: z.string().optional().describe('Google Flow account email'),
      projectId: z.string().optional().describe('Project ID (defaults to "default")'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      return agentService.getSettings(args.email, args.projectId ?? 'default');
    }),
  );

  // 8. flow_agent_update_settings
  mcpServer.tool(
    'flow_agent_update_settings',
    'Update Flow Agent settings (approval mode, up to 3 custom instructions, model defaults).',
    {
      email: z.string().optional().describe('Google Flow account email'),
      projectId: z.string().optional().describe('Project ID (defaults to "default")'),
      approval: z.enum(['ask', 'auto', 'always_ask']).optional().describe('Approval mode'),
      instructions: z.array(z.string()).max(3).optional().describe('Up to 3 custom instructions'),
      imageDefaults: z.object({
        model: z.string().min(1).optional().describe('Image model slug or label (nano-banana-2-lite, nano-banana-2.1, nano-banana-3)'),
        aspectRatio: z.string().min(1).optional().describe('Aspect ratio (8:1, 4:1, 21:9, 16:9, 3:2, 4:3, 5:4, 1:8, 1:4, 9:16, 2:3, 3:4, 4:5, 1:1)'),
        ratio: z.string().min(1).optional(),
        count: z.number().int().min(1).max(4).optional(),
        thinkingLevel: z.enum(['low', 'medium', 'high']).optional(),
        resolution: z.enum(['1K', '2K', '1k', '2k']).optional(),
      }).passthrough().optional().describe('Default image generation settings (3 Nano Banana models, 14 aspect ratios, Nano Banana 3 resolution: "1K" | "2K")'),
      videoDefaults: z.record(z.string(), z.unknown()).optional().describe('Default video generation settings'),
    },
    async (args) => executeTool(async () => {
      const agentService = resolveService(services, ['agent', 'agentService'], 'agentService');
      const patch = {};
      if (args.approval !== undefined) {
        patch.approval = args.approval;
      }
      if (args.instructions !== undefined) {
        patch.instructions = args.instructions;
      }
      if (args.imageDefaults !== undefined) {
        patch.imageDefaults = args.imageDefaults;
      }
      if (args.videoDefaults !== undefined) {
        patch.videoDefaults = args.videoDefaults;
      }
      return agentService.updateSettings(args.email, args.projectId ?? 'default', patch);
    }),
  );

  // 9. flow_list_characters
  mcpServer.tool(
    'flow_list_characters',
    'List saved Google Flow characters for an account.',
    {
      email: z.string().optional().describe('Google Flow account email'),
    },
    async (args) => executeTool(async () => {
      const charactersService = resolveService(services, ['characters', 'charactersService'], 'charactersService');
      return charactersService.listCharacters(args.email);
    }),
  );

  // 10. flow_list_voices
  mcpServer.tool(
    'flow_list_voices',
    'List available Google Flow voices (system presets and custom voices).',
    {
      email: z.string().optional().describe('Google Flow account email'),
      source: z.enum(['all', 'system', 'custom']).optional().describe('Filter voice source'),
    },
    async (args) => executeTool(async () => {
      const voicesService = resolveService(services, ['voices', 'voicesService'], 'voicesService');
      return voicesService.listVoices(args.email, { source: args.source ?? 'all' });
    }),
  );

  // 11. flow_list_assets
  mcpServer.tool(
    'flow_list_assets',
    'List Flow projects or media assets within a project.',
    {
      email: z.string().min(1).describe('Google Flow account email'),
      projectId: z.string().optional().describe('Project ID to list media from; omit to list projects'),
      mediaType: z.enum(['image', 'video']).optional().describe('Filter media by type'),
      limit: z.number().int().positive().optional().describe('Maximum items to return'),
    },
    async (args) => executeTool(async () => {
      const assetsService = resolveService(services, ['assets', 'assetsService'], 'assetsService');
      if (args.projectId) {
        return assetsService.listMedia(args.email, {
          projectId: args.projectId,
          mediaType: args.mediaType,
          limit: args.limit,
        });
      }
      return assetsService.listProjects(args.email);
    }),
  );

  // 12. flow_upload_image
  mcpServer.tool(
    'flow_upload_image',
    'Upload an image or reference asset to Google Flow from filePath, base64, or URL.',
    {
      email: z.string().optional().describe('Google Flow account email'),
      projectId: z.string().optional().describe('Optional Flow project ID'),
      filePath: z.string().optional().describe('Local file path to upload'),
      base64: z.string().optional().describe('Base64-encoded payload (optionally data URI)'),
      url: z.string().url().optional().describe('Remote HTTP(S) URL to fetch and upload'),
      contentType: z.string().optional().describe('MIME type (image/png, image/jpeg, image/webp, video/mp4)'),
    },
    async (args) => executeTool(async () => {
      const assetsService = resolveService(services, ['assets', 'assetsService'], 'assetsService');
      return assetsService.uploadAsset({
        email: args.email,
        projectId: args.projectId,
        filePath: args.filePath,
        base64: args.base64,
        url: args.url,
        contentType: args.contentType,
      });
    }),
  );

  // 13. flow_heal_selector
  mcpServer.tool(
    'flow_heal_selector',
    'List pending UI selector heal requests or submit candidate strategies for a pending healId.',
    {
      healId: z.string().optional().describe('Pending heal ID to resolve; omit to list pending heals'),
      strategies: z.array(z.record(z.string(), z.unknown())).optional().describe('Ordered candidate selector strategies'),
      strategy: z.record(z.string(), z.unknown()).optional().describe('Single candidate selector strategy'),
      rejected: z.boolean().optional().describe('Set true to reject the pending heal'),
      reason: z.string().optional().describe('Rejection reason when rejected=true'),
    },
    async (args) => executeTool(async () => {
      const jobsService = services.jobs ?? services.jobsService ?? null;
      if (!args.healId) {
        if (jobsService && typeof jobsService.listPendingHeals === 'function') {
          return { pending: jobsService.listPendingHeals() };
        }
        if (agentHealer && typeof agentHealer.listPendingHeals === 'function') {
          return { pending: agentHealer.listPendingHeals() };
        }
        throw new FlowApiError(
          'INTERNAL_ERROR',
          'JobsService or AgentHealer is not configured',
          HTTP_STATUS.INTERNAL_ERROR,
        );
      }

      const resolution = args.rejected
        ? { rejected: true, reason: args.reason ?? 'Heal rejected via MCP tool' }
        : args.strategies
          ? args.strategies
          : args.strategy
            ? [args.strategy]
            : null;

      if (jobsService && typeof jobsService.resolveHeal === 'function') {
        return jobsService.resolveHeal(args.healId, resolution);
      }
      if (agentHealer && typeof agentHealer.resolveHeal === 'function') {
        agentHealer.resolveHeal(args.healId, resolution);
        return {
          healId: args.healId,
          status: args.rejected ? 'rejected' : 'resolved',
        };
      }

      throw new FlowApiError(
        'INTERNAL_ERROR',
        'JobsService or AgentHealer is not configured',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }),
  );

  // 14. flow_create_project
  mcpServer.tool(
    'flow_create_project',
    'Create a new Google Flow project, optionally setting its title.',
    {
      email: z.string().optional().describe('Google Flow account email'),
      title: z.string().min(1).max(200).optional().describe('Optional project title'),
    },
    async (args) => executeTool(async () => {
      const assetsService = resolveService(services, ['assets', 'assetsService'], 'assetsService');
      return assetsService.createProject(args.email, { title: args.title });
    }),
  );

  // 15. flow_rename_project
  mcpServer.tool(
    'flow_rename_project',
    'Rename an existing Google Flow project.',
    {
      email: z.string().optional().describe('Google Flow account email'),
      projectId: z.string().min(1).describe('Project ID to rename'),
      title: z.string().min(1).max(200).describe('New project title'),
    },
    async (args) => executeTool(async () => {
      const assetsService = resolveService(services, ['assets', 'assetsService'], 'assetsService');
      return assetsService.renameProject(args.email, args.projectId, { title: args.title });
    }),
  );

  // 16. flow_delete_project
  mcpServer.tool(
    'flow_delete_project',
    'Delete a Google Flow project.',
    {
      email: z.string().optional().describe('Google Flow account email'),
      projectId: z.string().min(1).describe('Project ID to delete'),
    },
    async (args) => executeTool(async () => {
      const assetsService = resolveService(services, ['assets', 'assetsService'], 'assetsService');
      return assetsService.deleteProject(args.email, args.projectId);
    }),
  );

  mcpServer[CREATE_SERVER_FN] = () => createMcpServer(services, options);

  return mcpServer;
}

/**
 * Mount the MCP Streamable HTTP endpoint onto a Fastify instance at `/v1/google-flow/mcp`.
 */
export function mountMcpHttp(fastifyApp, mcpServer, options = {}) {
  const routePath = options.path ?? '/v1/google-flow/mcp';
  const sessions = new Map();
  let primaryUsed = false;

  fastifyApp.all(routePath, async (req, reply) => {
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        reply.code(404).send({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: `MCP session not found: ${sessionId}`,
          },
          id: null,
        });
        return;
      }

      reply.hijack();
      await existing.transport.handleRequest(req.raw, reply.raw, req.body);
      return;
    }

    let targetServer = mcpServer;
    if (!primaryUsed) {
      primaryUsed = true;
    } else if (typeof mcpServer?.[CREATE_SERVER_FN] === 'function') {
      targetServer = mcpServer[CREATE_SERVER_FN]();
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: options.enableJsonResponse ?? false,
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport, server: targetServer });
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
    };

    await targetServer.connect(transport);
    reply.hijack();
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  fastifyApp.addHook('onClose', async () => {
    for (const { transport } of sessions.values()) {
      await transport.close().catch(() => {});
    }
    sessions.clear();
  });

  return fastifyApp;
}

/**
 * Connect an McpServer instance to stdio transport for `--stdio` CLI mode.
 */
export async function startMcpStdio(mcpServer, options = {}) {
  const transport = new StdioServerTransport(options.stdin, options.stdout);
  await mcpServer.connect(transport);
  return { mcpServer, transport };
}
