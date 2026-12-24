import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { FlowApiError, HTTP_STATUS } from '../../src/state/errors.js';
import { AgentHealer } from '../../src/browser/healer/agent-healer.js';
import {
  MCP_TOOL_NAMES,
  createMcpServer,
  mountMcpHttp,
  startMcpStdio,
} from '../../src/transport/mcp-server.js';

const EXPECTED_TOOLS = [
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
];

function createMockServices() {
  const calls = [];
  const record = (name, args, result) => {
    calls.push({ name, args });
    return result;
  };

  return {
    calls,
    agentService: {
      createChat: async (params) => record('createChat', params, { statusCode: 202, chatId: 'chat-1', status: 'running' }),
      sendMessage: async (chatId, payload) => record('sendMessage', { chatId, payload }, { statusCode: 202, chatId, status: 'running' }),
      getChat: async (chatId, opts) => record('getChat', { chatId, opts }, { chatId, status: 'idle', events: [] }),
      answerApproval: async (chatId, decision) => record('answerApproval', { chatId, decision }, { chatId, decision, status: 'running' }),
      listChats: async (email, projectId) => record('listChats', { email, projectId }, { chats: [{ chatId: 'chat-1' }] }),
      renameChat: async (chatId, title) => record('renameChat', { chatId, title }, { chatId, title }),
      deleteChat: async (chatId) => record('deleteChat', { chatId }, { chatId, deleted: true }),
      getSettings: async (email, projectId) => record('getSettings', { email, projectId }, { email, projectId, approval: 'ask', instructions: [] }),
      updateSettings: async (email, projectId, patch) => record('updateSettings', { email, projectId, patch }, { email, projectId, ...patch }),
    },
    charactersService: {
      listCharacters: async (email) => record('listCharacters', { email }, [{ ref: 'character_1', name: 'Hero', voiceRef: null }]),
    },
    voicesService: {
      listVoices: async (email, params) => record('listVoices', { email, params }, [{ ref: 'Leda', name: 'Leda', source: 'system' }]),
    },
    assetsService: {
      listProjects: async (email) => record('listProjects', { email }, { email, projects: [{ id: 'proj-1' }] }),
      listMedia: async (email, opts) => record('listMedia', { email, opts }, { email, media: [{ id: 'm-1' }] }),
      uploadAsset: async (input) => record('uploadAsset', input, { media: { name: 'media-1' }, email: input.email }),
      createProject: async (email, body) => record('createProject', { email, body }, { email, projectId: 'proj-new', title: body?.title ?? null }),
      renameProject: async (email, projectId, body) => record('renameProject', { email, projectId, body }, { email, projectId, title: body.title, updated: true }),
      deleteProject: async (email, projectId) => record('deleteProject', { email, projectId }, { email, projectId, deleted: true }),
    },
    jobsService: {
      listPendingHeals: () => record('listPendingHeals', {}, [{ healId: 'heal-1', controlKey: 'composer.prompt' }]),
      resolveHeal: (healId, strategies) => record('resolveHeal', { healId, strategies }, { healId, status: 'resolved' }),
    },
  };
}

function parseToolText(result) {
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

function parseSseOrJson(body) {
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  assert.ok(dataLines.length > 0, `Expected SSE data line in body: ${body}`);
  return JSON.parse(dataLines[dataLines.length - 1]);
}

describe('MCP Server & Tools', () => {
  it('exposes exactly the 16 expected tools over MCP Client/InMemoryTransport', async () => {
    const services = createMockServices();
    const mcpServer = createMcpServer(services);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    assert.equal(names.length, 16);
    assert.deepEqual(names, EXPECTED_TOOLS);
    assert.deepEqual(MCP_TOOL_NAMES, EXPECTED_TOOLS);
    assert.equal(names.includes('flow_generate_image'), false);
    assert.equal(names.includes('flow_open'), false);

    await client.close();
    await mcpServer.close();
  });

  it('dispatches all 16 MCP tools to the corresponding domain services', async () => {
    const services = createMockServices();
    const mcpServer = createMcpServer(services);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1a. flow_agent_chat (create)
    const chatCreate = parseToolText(await client.callTool({
      name: 'flow_agent_chat',
      arguments: { email: 'user@example.com', prompt: 'Make a poster' },
    }));
    assert.equal(chatCreate.chatId, 'chat-1');

    // 1b. flow_agent_chat (follow-up)
    const chatFollowUp = parseToolText(await client.callTool({
      name: 'flow_agent_chat',
      arguments: { chatId: 'chat-1', prompt: 'Make it blue' },
    }));
    assert.equal(chatFollowUp.status, 'running');

    // 2. flow_agent_get_chat
    const gotChat = parseToolText(await client.callTool({
      name: 'flow_agent_get_chat',
      arguments: { chatId: 'chat-1', wait: 100, after: 0 },
    }));
    assert.equal(gotChat.chatId, 'chat-1');

    // 3. flow_agent_answer_approval
    const approval = parseToolText(await client.callTool({
      name: 'flow_agent_answer_approval',
      arguments: { chatId: 'chat-1', decision: 'approve' },
    }));
    assert.equal(approval.decision, 'approve');

    // 4. flow_agent_list_chats
    const listedChats = parseToolText(await client.callTool({
      name: 'flow_agent_list_chats',
      arguments: { email: 'user@example.com' },
    }));
    assert.equal(listedChats.chats.length, 1);

    // 5. flow_agent_rename_chat
    const renamed = parseToolText(await client.callTool({
      name: 'flow_agent_rename_chat',
      arguments: { chatId: 'chat-1', title: 'Poster Project' },
    }));
    assert.equal(renamed.title, 'Poster Project');

    // 6. flow_agent_delete_chat
    const deleted = parseToolText(await client.callTool({
      name: 'flow_agent_delete_chat',
      arguments: { chatId: 'chat-1' },
    }));
    assert.equal(deleted.deleted, true);

    // 7. flow_agent_get_settings
    const settings = parseToolText(await client.callTool({
      name: 'flow_agent_get_settings',
      arguments: { email: 'user@example.com', projectId: 'proj-1' },
    }));
    assert.equal(settings.approval, 'ask');

    // 8. flow_agent_update_settings
    const updatedSettings = parseToolText(await client.callTool({
      name: 'flow_agent_update_settings',
      arguments: { email: 'user@example.com', approval: 'auto', instructions: ['Be concise'] },
    }));
    assert.equal(updatedSettings.approval, 'auto');

    // 9. flow_list_characters
    const chars = parseToolText(await client.callTool({
      name: 'flow_list_characters',
      arguments: { email: 'user@example.com' },
    }));
    assert.equal(chars[0].ref, 'character_1');

    // 10. flow_list_voices
    const voices = parseToolText(await client.callTool({
      name: 'flow_list_voices',
      arguments: { email: 'user@example.com', source: 'system' },
    }));
    assert.equal(voices[0].ref, 'Leda');

    // 11a. flow_list_assets (projects)
    const projects = parseToolText(await client.callTool({
      name: 'flow_list_assets',
      arguments: { email: 'user@example.com' },
    }));
    assert.equal(projects.projects[0].id, 'proj-1');

    // 11b. flow_list_assets (media)
    const media = parseToolText(await client.callTool({
      name: 'flow_list_assets',
      arguments: { email: 'user@example.com', projectId: 'proj-1', mediaType: 'image' },
    }));
    assert.equal(media.media[0].id, 'm-1');

    // 12. flow_upload_image
    const uploaded = parseToolText(await client.callTool({
      name: 'flow_upload_image',
      arguments: { email: 'user@example.com', base64: 'AQID', contentType: 'image/png' },
    }));
    assert.equal(uploaded.media.name, 'media-1');

    // 13a. flow_heal_selector (list)
    const pending = parseToolText(await client.callTool({
      name: 'flow_heal_selector',
      arguments: {},
    }));
    assert.equal(pending.pending[0].healId, 'heal-1');

    // 13b. flow_heal_selector (resolve)
    const healed = parseToolText(await client.callTool({
      name: 'flow_heal_selector',
      arguments: { healId: 'heal-1', strategies: [{ type: 'role', role: 'button', name: 'Send' }] },
    }));
    assert.equal(healed.status, 'resolved');

    // 14. flow_create_project
    const createdProj = parseToolText(await client.callTool({
      name: 'flow_create_project',
      arguments: { email: 'user@example.com', title: 'Temp Project' },
    }));
    assert.equal(createdProj.projectId, 'proj-new');
    assert.equal(createdProj.title, 'Temp Project');

    // 15. flow_rename_project
    const renamedProj = parseToolText(await client.callTool({
      name: 'flow_rename_project',
      arguments: { email: 'user@example.com', projectId: 'proj-new', title: 'Renamed Project' },
    }));
    assert.equal(renamedProj.title, 'Renamed Project');
    assert.equal(renamedProj.updated, true);

    // 16. flow_delete_project
    const deletedProj = parseToolText(await client.callTool({
      name: 'flow_delete_project',
      arguments: { email: 'user@example.com', projectId: 'proj-new' },
    }));
    assert.equal(deletedProj.deleted, true);

    await client.close();
    await mcpServer.close();
  });

  it('normalizes FlowApiError into MCP isError payload', async () => {
    const services = createMockServices();
    services.agentService.deleteChat = async () => {
      throw new FlowApiError('CHAT_NOT_FOUND', 'Chat not found', HTTP_STATUS.NOT_FOUND, { chatId: 'missing' });
    };

    const mcpServer = createMcpServer(services);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const res = await client.callTool({
      name: 'flow_agent_delete_chat',
      arguments: { chatId: 'missing' },
    });
    assert.equal(res.isError, true);
    const payload = parseToolText(res);
    assert.equal(payload.code, 'CHAT_NOT_FOUND');
    assert.equal(payload.statusCode, 404);
    assert.equal(payload.chatId, 'missing');

    await client.close();
    await mcpServer.close();
  });

  it('mounts Streamable HTTP at /v1/google-flow/mcp and serves initialize, tools/list, and tools/call', async () => {
    const services = createMockServices();
    const mcpServer = createMcpServer(services);
    const app = Fastify();
    mountMcpHttp(app, mcpServer);

    const initRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-test', version: '1.0.0' },
        },
      },
    });

    assert.equal(initRes.statusCode, 200);
    const sessionId = initRes.headers['mcp-session-id'];
    assert.ok(sessionId, 'Expected mcp-session-id header from initialize');

    const listRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      },
    });

    assert.equal(listRes.statusCode, 200);
    const listRpc = parseSseOrJson(listRes.body);
    assert.equal(listRpc.result.tools.length, 16);
    assert.deepEqual(listRpc.result.tools.map((t) => t.name), EXPECTED_TOOLS);

    const callRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'flow_list_characters',
          arguments: { email: 'user@example.com' },
        },
      },
    });

    assert.equal(callRes.statusCode, 200);
    const callRpc = parseSseOrJson(callRes.body);
    const parsed = JSON.parse(callRpc.result.content[0].text);
    assert.equal(parsed[0].ref, 'character_1');

    const missingSessionRes = await app.inject({
      method: 'POST',
      url: '/v1/google-flow/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': 'nonexistent-session',
      },
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
        params: {},
      },
    });
    assert.equal(missingSessionRes.statusCode, 404);

    await app.close();
  });

  it('wires AgentHealer sampling/createMessage hook when client supports sampling', async () => {
    const services = createMockServices();
    const agentHealer = new AgentHealer();
    services.agentHealer = agentHealer;

    const mcpServer = createMcpServer(services);
    assert.equal(typeof agentHealer.samplingCallback, 'function');

    const client = new Client(
      { name: 'sampling-client', version: '1.0.0' },
      { capabilities: { sampling: {} } },
    );

    const { CreateMessageRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    client.setRequestHandler(CreateMessageRequestSchema, async () => ({
      role: 'assistant',
      content: {
        type: 'text',
        text: JSON.stringify({ strategies: [{ type: 'role', role: 'button', name: 'Generate' }] }),
      },
      model: 'mock-model',
      stopReason: 'endTurn',
    }));

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const response = await agentHealer.samplingCallback({
      method: 'sampling/createMessage',
      params: {
        messages: [{ role: 'user', content: { type: 'text', text: 'Heal selector' } }],
        maxTokens: 256,
      },
    });

    assert.equal(response.model, 'mock-model');
    assert.ok(response.content.text.includes('Generate'));

    await client.close();
    await mcpServer.close();
  });

  it('connects stdio transport via startMcpStdio', async () => {
    const services = createMockServices();
    const mcpServer = createMcpServer(services);
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    const { transport } = await startMcpStdio(mcpServer, { stdin, stdout });
    assert.ok(transport);

    await mcpServer.close();
  });
});
