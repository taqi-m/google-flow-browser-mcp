import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { initDb } from '../state/db.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { SmartLocator } from '../browser/healer/smart-locator.js';
import { ProfilePool } from '../browser/profile-pool.js';
import {
  AgentSettingsDrawer,
  VALID_APPROVALS,
  VALID_IMAGE_RESOLUTIONS,
  MAX_AGENT_INSTRUCTIONS,
} from '../pom/AgentSettingsDrawer.js';
import {
  AgentChatPanel,
  MAX_CHAT_TITLE_LENGTH,
  APPROVAL_DECISIONS,
} from '../pom/AgentChatPanel.js';

export {
  VALID_APPROVALS,
  MAX_AGENT_INSTRUCTIONS,
  MAX_CHAT_TITLE_LENGTH,
  APPROVAL_DECISIONS,
};

export const APPROVAL_EXPIRY_MS = 4 * 60 * 1000;
export const MAX_WAIT_MS = 50_000;
export const VALID_SSE_EVENTS = Object.freeze([
  'message',
  'tool_call',
  'approval_required',
  'media',
  'turn_end',
  'healing_required',
  'error',
]);

const DEFAULT_IMAGE_MODELS = Object.freeze([
  'nano-banana-2-lite',
  'nano-banana-2.1',
  'nano-banana-3',
]);

const DEFAULT_VIDEO_MODELS = Object.freeze([
  'veo-3.1-fast',
  'veo-3.1-quality',
  'omni-1.2',
]);

let defaultProfilePool = null;

function getDefaultProfilePool() {
  if (!defaultProfilePool) {
    defaultProfilePool = new ProfilePool();
  }
  return defaultProfilePool;
}

function safeJsonParse(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function resolveAccountEmail(email, db) {
  if (typeof email === 'string' && email.trim()) {
    return email.trim();
  }
  const fallback = db?.accounts?.getDefault?.()?.email;
  if (fallback) {
    return fallback;
  }
  throw new FlowApiError(
    'VALIDATION_ERROR',
    'Account email is required',
    HTTP_STATUS.BAD_REQUEST,
  );
}

function settingsKey(email, projectId) {
  const normalizedProject = projectId ? String(projectId).trim() : 'default';
  return `${email}::${normalizedProject || 'default'}`;
}

function buildDefaultSettings(email, projectId) {
  return {
    email,
    projectId: projectId ? String(projectId).trim() : 'default',
    approval: 'ask',
    instructions: [],
    imageDefaults: {
      model: 'nano-banana-2-lite',
      aspectRatio: '16:9',
      count: 4,
      thinkingLevel: 'high',
    },
    videoDefaults: {
      model: 'veo-3.1-fast',
      aspectRatio: '16:9',
      count: 1,
      duration: 8,
      resolution: '720p',
    },
    models: {
      image: [...DEFAULT_IMAGE_MODELS],
      video: [...DEFAULT_VIDEO_MODELS],
    },
  };
}

function cloneSettings(settings) {
  return {
    ...settings,
    instructions: [...settings.instructions],
    imageDefaults: { ...settings.imageDefaults },
    videoDefaults: { ...settings.videoDefaults },
    models: {
      image: [...settings.models.image],
      video: [...settings.models.video],
    },
  };
}

function formatSseFrame(row) {
  return {
    id: row.id,
    event: row.event_type,
    data: safeJsonParse(row.payload_json),
    createdAt: row.created_at,
  };
}

function formatChatSummary(row) {
  return {
    chatId: row.chat_id,
    email: row.email,
    projectId: row.project_id ?? null,
    title: row.title ?? null,
    status: row.status ?? 'idle',
    approvalMode: row.approval_mode ?? 'ask',
    pendingApproval: safeJsonParse(row.pending_approval_json),
    updatedAt: row.updated_at,
  };
}

function normalizeSseEventType(eventType) {
  const normalized = String(eventType ?? '').trim();
  if (!VALID_SSE_EVENTS.includes(normalized)) {
    throw new FlowApiError(
      'VALIDATION_ERROR',
      `Invalid SSE event type "${eventType}". Expected one of: ${VALID_SSE_EVENTS.join(', ')}`,
      HTTP_STATUS.BAD_REQUEST,
      { eventType, allowed: VALID_SSE_EVENTS },
    );
  }
  return normalized;
}

/**
 * Create the Flow Agent domain service bound to SQLite repositories,
 * an in-process SSE event bus, and optional browser POM runners.
 */
export function createAgentService(deps = {}) {
  const db = deps.db ?? initDb(':memory:', { config: false });
  const eventBus = deps.eventBus ?? new EventEmitter();
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const settingsStore = deps.settingsStore ?? new Map();
  const defaultSyncToBrowser = Boolean(deps.profilePool);

  eventBus.setMaxListeners(0);

  function shouldSyncToBrowser(options = {}, params = {}) {
    if (options.chatPanel || options.settingsDrawer) {
      return true;
    }
    if (options.syncToBrowser !== undefined) {
      return Boolean(options.syncToBrowser);
    }
    if (params?.syncToBrowser !== undefined) {
      return Boolean(params.syncToBrowser);
    }
    return defaultSyncToBrowser;
  }

  async function runWithAgentPom(email, fn, options = {}) {
    if (typeof options.runWithProfile === 'function') {
      return options.runWithProfile(email, fn, options);
    }
    if (typeof deps.runWithProfile === 'function') {
      return deps.runWithProfile(email, fn, options);
    }

    if (options.settingsDrawer || options.chatPanel) {
      return fn({
        email,
        settingsDrawer: options.settingsDrawer ?? null,
        chatPanel: options.chatPanel ?? null,
      });
    }

    const pool = options.profilePool ?? deps.profilePool ?? getDefaultProfilePool();
    let entry = pool.get(email);
    if (!entry) {
      entry = await pool.attach(email, options.attachOptions ?? {});
    }

    const sniffer = options.sniffer ?? entry.sniffer ?? new NetworkSniffer(entry.page);
    if (!entry.sniffer && !options.sniffer) {
      entry.sniffer = sniffer;
    }
    const smartLocator = options.smartLocator ?? entry.smartLocator ?? new SmartLocator({
      healer: options.healer ?? deps.healer,
    });
    if (!entry.smartLocator && !options.smartLocator) {
      entry.smartLocator = smartLocator;
    }

    const baseUrl = (options.baseUrl ?? deps.baseUrl ?? 'https://flow.google.com').replace(/\/+$/, '');
    if (options.projectId && options.projectId !== 'default' && typeof entry.page?.goto === 'function') {
      const currentUrl = typeof entry.page.url === 'function' ? entry.page.url() : '';
      if (!currentUrl.includes(`/project/${options.projectId}`)) {
        await entry.page.goto(`${baseUrl}/project/${options.projectId}`, { waitUntil: 'domcontentloaded' });
      }
      if (typeof entry.page.getByRole === 'function') {
        await Promise.race([
          entry.page.getByRole('button', { name: 'Flow Agent' }).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
          entry.page.getByRole('button', { name: 'Agent settings' }).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
          entry.page.getByRole('button', { name: 'Settings trigger' }).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}),
        ]);
      } else {
        await entry.page.waitForTimeout?.(800);
      }
    }

    const pomOpts = {
      page: entry.page,
      smartLocator,
      sniffer,
      baseUrl: options.baseUrl ?? deps.baseUrl,
      screenshotsDir: options.screenshotsDir ?? deps.screenshotsDir,
      jobid: options.jobid ?? null,
    };

    return fn({
      email,
      entry,
      page: entry.page,
      sniffer,
      smartLocator,
      settingsDrawer: new AgentSettingsDrawer(pomOpts),
      chatPanel: new AgentChatPanel(pomOpts),
    });
  }

  /**
   * Append an ordered SSE event to SQLite `sse_events`, update chat state
   * for lifecycle events (`approval_required`, `turn_end`, `error`), and notify listeners.
   */
  function emitChatEvent(chatId, eventType, payload = null) {
    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    const normalizedType = normalizeSseEventType(eventType);

    if (normalizedType === 'approval_required') {
      const pendingPayload = {
        ...(payload && typeof payload === 'object' ? payload : { detail: payload }),
        createdAt: payload?.createdAt ?? now(),
      };
      db.chats.update(chatId, {
        status: 'waiting_approval',
        pending_approval_json: pendingPayload,
      });
    } else if (normalizedType === 'turn_end' || normalizedType === 'error') {
      db.chats.update(chatId, {
        status: 'idle',
        pending_approval_json: null,
      });
    }

    const row = db.sseEvents.append(chatId, normalizedType, payload);
    eventBus.emit(`chat:${chatId}`, row);
    eventBus.emit('event', row);
    return formatSseFrame(row);
  }

  async function runTurnAsync(chatId, payload, options = {}) {
    const turnRunner = options.turnRunner ?? deps.turnRunner;

    if (typeof turnRunner === 'function') {
      try {
        await turnRunner({
          chatId,
          payload,
          emit: (type, data) => emitChatEvent(chatId, type, data),
        });
        const current = db.chats.get(chatId);
        if (current && current.status === 'running') {
          emitChatEvent(chatId, 'turn_end', { chatId });
        }
      } catch (err) {
        if (db.chats.get(chatId)) {
          emitChatEvent(chatId, 'error', {
            code: err?.code ?? 'INTERNAL_ERROR',
            message: err?.message ?? 'Agent turn failed',
          });
        }
      }
      return;
    }

    if (shouldSyncToBrowser(options)) {
      const chat = db.chats.get(chatId);
      try {
        await runWithAgentPom(
          chat.email,
          async ({ chatPanel }) => {
            if (!chatPanel) {
              return;
            }
            let unsubscribe = null;
            let observedTerminal = false;
            if (typeof chatPanel.observeLiveTurns === 'function') {
              unsubscribe = chatPanel.observeLiveTurns((ev) => {
                if (db.chats.get(chatId) && VALID_SSE_EVENTS.includes(ev.type)) {
                  if (ev.type === 'approval_required' || ev.type === 'turn_end' || ev.type === 'error') {
                    observedTerminal = true;
                  }
                  emitChatEvent(chatId, ev.type, ev.data);
                }
              });
            }
            try {
              const baseline = !options.isCreate && typeof chatPanel.snapshotTurnState === 'function'
                ? await chatPanel.snapshotTurnState()
                : { goodCount: 0, errorCount: 0 };
              if (options.isCreate && typeof chatPanel.createChat === 'function') {
                await chatPanel.createChat({ prompt: payload?.prompt });
              } else if (typeof chatPanel.sendTurn === 'function' && payload?.prompt) {
                await chatPanel.sendTurn(payload.prompt);
              }
              if (!observedTerminal && typeof chatPanel.waitForTurnResult === 'function') {
                const turnResult = await chatPanel.waitForTurnResult({
                  baseline,
                  timeoutMs: options.turnTimeoutMs,
                });
                if (!observedTerminal && db.chats.get(chatId)) {
                  if (turnResult.status === 'approval_required') {
                    emitChatEvent(chatId, 'approval_required', {
                      chatId,
                      source: 'browser_dom',
                    });
                  } else if (turnResult.status === 'error') {
                    emitChatEvent(chatId, 'error', {
                      code: 'FLOW_AGENT_ERROR',
                      message: turnResult.message ?? 'Flow Agent turn failed',
                    });
                  } else {
                    emitChatEvent(chatId, 'turn_end', {
                      chatId,
                      timedOut: Boolean(turnResult.timedOut),
                    });
                  }
                }
              }
            } finally {
              unsubscribe?.();
            }
          },
          { ...options, projectId: chat.project_id ?? options.projectId },
        );
      } catch (err) {
        if (db.chats.get(chatId)) {
          emitChatEvent(chatId, 'error', {
            code: err?.code ?? 'INTERNAL_ERROR',
            message: err?.message ?? 'Agent browser turn failed',
          });
        }
      }
    }
  }

  /**
   * Read Agent settings for an account/project (syncing from live drawer when browser-backed).
   */
  async function getSettings(email, projectId = 'default', options = {}) {
    const accountEmail = resolveAccountEmail(email, db);
    const key = settingsKey(accountEmail, projectId);
    if (!settingsStore.has(key)) {
      settingsStore.set(key, buildDefaultSettings(accountEmail, projectId));
    }
    const current = settingsStore.get(key);

    if (shouldSyncToBrowser(options)) {
      await runWithAgentPom(
        accountEmail,
        async ({ settingsDrawer }) => {
          if (settingsDrawer && typeof settingsDrawer.readLiveSettings === 'function') {
            const live = await settingsDrawer.readLiveSettings();
            if (live.approval !== undefined) {
              current.approval = live.approval;
            }
            if (Array.isArray(live.instructions)) {
              current.instructions = live.instructions;
            }
            if (live.imageDefaults) {
              current.imageDefaults = { ...current.imageDefaults, ...live.imageDefaults };
            }
            if (live.videoDefaults) {
              current.videoDefaults = { ...current.videoDefaults, ...live.videoDefaults };
            }
          }
        },
        { ...options, projectId },
      );
      settingsStore.set(key, current);
    }

    return cloneSettings(current);
  }

  /**
   * Update Agent settings for an account/project, enforcing `instructions.length <= 3`.
   */
  async function updateSettings(email, projectId = 'default', patch = {}, options = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Settings patch must be an object',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const accountEmail = resolveAccountEmail(email, db);
    const current = await getSettings(accountEmail, projectId, { syncToBrowser: false });

    if (patch.approval !== undefined) {
      const normalizedApproval = String(patch.approval ?? '').trim().toLowerCase();
      if (!VALID_APPROVALS.includes(normalizedApproval)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          `Invalid approval "${patch.approval}". Expected "ask" or "auto"`,
          HTTP_STATUS.BAD_REQUEST,
          { approval: patch.approval, allowed: VALID_APPROVALS },
        );
      }
      current.approval = normalizedApproval;
    }

    if (patch.instructions !== undefined) {
      if (!Array.isArray(patch.instructions)) {
        throw new FlowApiError(
          'VALIDATION_ERROR',
          'instructions must be an array of strings',
          HTTP_STATUS.BAD_REQUEST,
        );
      }
      if (patch.instructions.length > MAX_AGENT_INSTRUCTIONS) {
        throw new FlowApiError(
          'LIMIT_EXCEEDED',
          `Agent instructions cannot exceed ${MAX_AGENT_INSTRUCTIONS} items (received ${patch.instructions.length})`,
          HTTP_STATUS.BAD_REQUEST,
          { count: patch.instructions.length, max: MAX_AGENT_INSTRUCTIONS },
        );
      }
      current.instructions = patch.instructions.map((item) => String(item ?? '').trim());
    }

    if (patch.imageDefaults && typeof patch.imageDefaults === 'object') {
      const nextImageDefaults = { ...patch.imageDefaults };
      if (nextImageDefaults.resolution !== undefined) {
        const normalizedRes = String(nextImageDefaults.resolution ?? '').trim().toUpperCase();
        if (!VALID_IMAGE_RESOLUTIONS.includes(normalizedRes)) {
          throw new FlowApiError(
            'VALIDATION_ERROR',
            `Invalid imageDefaults.resolution "${nextImageDefaults.resolution}". Expected one of: ${VALID_IMAGE_RESOLUTIONS.join(', ')}`,
            HTTP_STATUS.BAD_REQUEST,
            { resolution: nextImageDefaults.resolution, allowed: VALID_IMAGE_RESOLUTIONS },
          );
        }
        nextImageDefaults.resolution = normalizedRes;
      }
      current.imageDefaults = { ...current.imageDefaults, ...nextImageDefaults };
    }
    if (patch.videoDefaults && typeof patch.videoDefaults === 'object') {
      current.videoDefaults = { ...current.videoDefaults, ...patch.videoDefaults };
    }

    if (shouldSyncToBrowser(options, patch)) {
      await runWithAgentPom(
        accountEmail,
        async ({ settingsDrawer }) => {
          if (settingsDrawer && typeof settingsDrawer.applySettings === 'function') {
            await settingsDrawer.applySettings({
              approval: patch.approval,
              instructions: patch.instructions,
              imageDefaults: patch.imageDefaults,
              videoDefaults: patch.videoDefaults,
            });
          }
        },
        { ...options, projectId },
      );
    }

    settingsStore.set(settingsKey(accountEmail, projectId), current);
    return cloneSettings(current);
  }

  /**
   * Create a new Agent chat thread and return 202 `{ chatId, status: 'running' }` immediately.
   */
  async function createChat(emailOrParams, payloadOrOptions = {}, maybeOptions = {}) {
    let params;
    let options;
    let rawEmail;

    if (emailOrParams && typeof emailOrParams === 'object') {
      params = emailOrParams;
      options = payloadOrOptions ?? {};
      rawEmail = params.email;
    } else {
      rawEmail = emailOrParams;
      params = payloadOrOptions ?? {};
      options = maybeOptions ?? {};
    }

    const accountEmail = resolveAccountEmail(rawEmail, db);
    const projectId = params.projectId ?? null;
    const settings = await getSettings(accountEmail, projectId ?? 'default', { syncToBrowser: false });
    const chatId = params.chatId ?? crypto.randomUUID();
    const title = params.title
      ? String(params.title).trim().slice(0, MAX_CHAT_TITLE_LENGTH)
      : (params.prompt ? String(params.prompt).trim().slice(0, 80) : 'New Agent Chat');

    const approvalMode = params.approval ?? settings.approval ?? 'ask';

    db.chats.upsert({
      chat_id: chatId,
      email: accountEmail,
      project_id: projectId,
      title,
      status: 'running',
      approval_mode: approvalMode,
      pending_approval_json: null,
    });

    if (params.prompt) {
      emitChatEvent(chatId, 'message', {
        role: 'user',
        text: String(params.prompt),
      });
    }

    if (shouldSyncToBrowser(options, params)) {
      queueMicrotask(() => {
        runTurnAsync(chatId, params, { ...options, syncToBrowser: true, isCreate: true });
      });
    } else {
      queueMicrotask(() => {
        runTurnAsync(chatId, params, { ...options, isCreate: true });
      });
    }

    return {
      statusCode: 202,
      chatId,
      status: 'running',
    };
  }

  /**
   * List Agent chat threads newest first (optionally syncing from Flow web app).
   */
  async function listChats(email, projectId = null, options = {}) {
    const accountEmail = email ? resolveAccountEmail(email, db) : null;

    if (options.chatPanel || options.syncFromBrowser) {
      const targetEmail = accountEmail ?? resolveAccountEmail(null, db);
      await runWithAgentPom(
        targetEmail,
        async ({ chatPanel }) => {
          if (!chatPanel || typeof chatPanel.listChats !== 'function') {
            return;
          }
          const remoteChats = await chatPanel.listChats(options);
          for (const entry of remoteChats) {
            const existing = db.chats.get(entry.chatId);
            if (!existing) {
              db.chats.upsert({
                chat_id: entry.chatId,
                email: targetEmail,
                project_id: projectId ?? null,
                title: entry.title ?? null,
                status: 'idle',
                approval_mode: 'ask',
                updated_at: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : undefined,
              });
            }
          }
        },
        options,
      );
    }

    const filters = {};
    if (accountEmail) {
      filters.email = accountEmail;
    }
    if (projectId) {
      filters.projectId = projectId;
    }

    return db.chats.list(filters).map(formatChatSummary);
  }

  /**
   * Get chat details, turns, tool calls, media links, and `lastEventId`.
   * Supports `wait: true` long-polling up to 50s for new events after `after`.
   */
  async function getChat(chatId, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    let chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    const afterId = options.after !== undefined && options.after !== null
      ? Number(options.after)
      : 0;
    const safeAfter = Number.isFinite(afterId) && afterId >= 0 ? afterId : 0;

    if (options.wait) {
      const requestedWait = options.waitMs !== undefined
        ? Number(options.waitMs)
        : (typeof options.wait === 'number' ? options.wait : MAX_WAIT_MS);
      const waitMs = Math.max(0, Math.min(Number.isFinite(requestedWait) ? requestedWait : MAX_WAIT_MS, MAX_WAIT_MS));
      const existingNew = db.sseEvents.listAfter(chatId, safeAfter);

      if (existingNew.length === 0 && chat.status !== 'idle' && waitMs > 0) {
        await new Promise((resolve) => {
          let settled = false;
          let timer = null;

          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            eventBus.off(`chat:${chatId}`, onEvent);
            if (timer) {
              clearTimeout(timer);
            }
            resolve();
          };

          const onEvent = () => {
            finish();
          };

          eventBus.on(`chat:${chatId}`, onEvent);
          timer = setTimeout(finish, waitMs);
          timer.unref?.();

          // Re-check in case an event arrived before listener registration
          if (db.sseEvents.listAfter(chatId, safeAfter).length > 0) {
            finish();
          }
        });
        chat = db.chats.get(chatId) ?? chat;
      }
    }

    const allEvents = db.sseEvents.listAfter(chatId, 0);
    const lastEventId = allEvents.length > 0 ? allEvents[allEvents.length - 1].id : 0;

    let selectedEvents = safeAfter > 0
      ? allEvents.filter((ev) => ev.id > safeAfter)
      : allEvents;

    if (Number.isInteger(options.limit) && options.limit > 0 && selectedEvents.length > options.limit) {
      selectedEvents = selectedEvents.slice(-options.limit);
    }

    const frames = selectedEvents.map(formatSseFrame);
    const turns = frames.filter((ev) => ev.event === 'message');
    const toolCalls = frames.filter((ev) => ev.event === 'tool_call');
    const media = options.media === false
      ? []
      : frames.filter((ev) => ev.event === 'media').map((ev) => ev.data);

    return {
      ...formatChatSummary(chat),
      turns,
      toolCalls,
      media,
      events: frames,
      lastEventId,
    };
  }

  /**
   * Async generator replaying SQLite `sse_events` after `afterEventId`
   * and then streaming live events until `turn_end` or abort.
   */
  async function* streamChat(chatId, afterEventId = 0, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    let cursor = Number.isFinite(Number(afterEventId)) && Number(afterEventId) >= 0
      ? Number(afterEventId)
      : 0;

    const queue = [];
    let notify = null;

    const onEvent = (row) => {
      queue.push(row);
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    const onAbort = () => {
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    eventBus.on(`chat:${chatId}`, onEvent);
    options.signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      // Replay persisted events first (including any inserted right before listener attached)
      const missed = db.sseEvents.listAfter(chatId, cursor);
      for (const row of missed) {
        if (row.id <= cursor) {
          continue;
        }
        cursor = row.id;
        yield formatSseFrame(row);
        if (row.event_type === 'turn_end') {
          return;
        }
      }

      // Stream live events until turn_end or abort
      while (!options.signal?.aborted) {
        while (queue.length > 0) {
          const row = queue.shift();
          if (row.id <= cursor) {
            continue;
          }
          cursor = row.id;
          yield formatSseFrame(row);
          if (row.event_type === 'turn_end') {
            return;
          }
        }

        if (options.signal?.aborted) {
          return;
        }

        await new Promise((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      eventBus.off(`chat:${chatId}`, onEvent);
      options.signal?.removeEventListener?.('abort', onAbort);
    }
  }

  /**
   * Send a follow-up message in an existing chat; rejects 409 if a turn is already running.
   */
  async function sendMessage(chatId, payload = {}, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    if (chat.status === 'running' || chat.status === 'waiting_approval') {
      throw new FlowApiError(
        'TURN_IN_PROGRESS',
        `Chat "${chatId}" already has a turn in progress`,
        HTTP_STATUS.CONFLICT,
        { chatId, status: chat.status },
      );
    }

    const prompt = typeof payload === 'string'
      ? payload
      : (payload?.prompt ?? payload?.message ?? '');

    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Message prompt must be a non-empty string',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    db.chats.update(chatId, { status: 'running' });

    emitChatEvent(chatId, 'message', {
      role: 'user',
      text: prompt.trim(),
    });

    const normalizedPayload = typeof payload === 'string'
      ? { prompt: prompt.trim() }
      : { ...payload, prompt: prompt.trim() };

    if (shouldSyncToBrowser(options, normalizedPayload)) {
      queueMicrotask(() => {
        runTurnAsync(chatId, normalizedPayload, { ...options, syncToBrowser: true, isCreate: false });
      });
    } else {
      queueMicrotask(() => {
        runTurnAsync(chatId, normalizedPayload, { ...options, isCreate: false });
      });
    }

    return {
      statusCode: 202,
      chatId,
      status: 'running',
    };
  }

  /**
   * Answer a pending credit-spend approval ('approve' | 'always' | 'reject').
   * Rejects 410 Gone if the pending approval is older than 4 minutes.
   */
  async function answerApproval(chatId, decision, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const normalizedDecision = typeof decision === 'string'
      ? decision.trim().toLowerCase()
      : '';
    if (!APPROVAL_DECISIONS.includes(normalizedDecision)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid approval decision "${decision}"; expected one of: ${APPROVAL_DECISIONS.join(', ')}`,
        HTTP_STATUS.BAD_REQUEST,
        { decision, allowed: APPROVAL_DECISIONS },
      );
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    const pending = safeJsonParse(chat.pending_approval_json);
    if (!pending) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Chat "${chatId}" has no pending approval request`,
        HTTP_STATUS.BAD_REQUEST,
        { chatId },
      );
    }

    const requestedAt = Number(pending.createdAt ?? pending.timestamp ?? Date.parse(pending.created_at ?? ''));
    const ageMs = now() - requestedAt;
    if (!Number.isFinite(ageMs) || ageMs > APPROVAL_EXPIRY_MS) {
      db.chats.update(chatId, {
        status: 'idle',
        pending_approval_json: null,
      });
      throw new FlowApiError(
        'APPROVAL_EXPIRED',
        'Pending approval request expired after 4 minutes',
        HTTP_STATUS.GONE,
        { chatId, ageMs, maxAgeMs: APPROVAL_EXPIRY_MS },
      );
    }

    if (shouldSyncToBrowser(options)) {
      await runWithAgentPom(
        chat.email,
        async ({ chatPanel }) => {
          if (chatPanel && typeof chatPanel.answerApproval === 'function') {
            await chatPanel.answerApproval(normalizedDecision, options);
          }
        },
        options,
      );
    }

    const nextApprovalMode = normalizedDecision === 'always'
      ? 'auto'
      : chat.approval_mode;

    if (normalizedDecision === 'always') {
      const settings = await getSettings(chat.email, chat.project_id ?? 'default');
      settings.approval = 'auto';
      settingsStore.set(settingsKey(chat.email, chat.project_id ?? 'default'), settings);
    }

    const nextStatus = normalizedDecision === 'reject' ? 'idle' : 'running';
    db.chats.update(chatId, {
      status: nextStatus,
      approval_mode: nextApprovalMode,
      pending_approval_json: null,
    });

    emitChatEvent(chatId, 'message', {
      type: 'approval_decision',
      decision: normalizedDecision,
    });

    if (normalizedDecision === 'reject') {
      emitChatEvent(chatId, 'turn_end', {
        chatId,
        reason: 'approval_rejected',
      });
    }

    return {
      chatId,
      decision: normalizedDecision,
      answered: true,
      status: nextStatus,
    };
  }

  /**
   * Rename a chat thread (enforces <= 200 characters).
   */
  async function renameChat(chatId, title, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (!title || typeof title !== 'string' || !title.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Chat title must be a non-empty string',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const normalizedTitle = title.trim();
    if (normalizedTitle.length > MAX_CHAT_TITLE_LENGTH) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Chat title exceeds maximum length of ${MAX_CHAT_TITLE_LENGTH} characters`,
        HTTP_STATUS.BAD_REQUEST,
        { maxLength: MAX_CHAT_TITLE_LENGTH, actualLength: normalizedTitle.length },
      );
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    if (options.chatPanel || options.syncToBrowser === true) {
      await runWithAgentPom(
        chat.email,
        async ({ chatPanel }) => {
          if (chatPanel && typeof chatPanel.renameChat === 'function') {
            await chatPanel.renameChat(chatId, normalizedTitle, options);
          }
        },
        options,
      );
    }

    db.chats.update(chatId, { title: normalizedTitle });
    return {
      chatId,
      title: normalizedTitle,
    };
  }

  /**
   * Delete a chat thread and its SSE history while keeping project media intact.
   */
  async function deleteChat(chatId, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const chat = db.chats.get(chatId);
    if (!chat) {
      throw new FlowApiError(
        'CHAT_NOT_FOUND',
        `Chat "${chatId}" not found`,
        HTTP_STATUS.NOT_FOUND,
        { chatId },
      );
    }

    if (options.chatPanel || options.syncToBrowser === true) {
      await runWithAgentPom(
        chat.email,
        async ({ chatPanel }) => {
          if (chatPanel && typeof chatPanel.deleteChat === 'function') {
            await chatPanel.deleteChat(chatId, options);
          }
        },
        options,
      );
    }

    db.chats.delete(chatId);
    return {
      chatId,
      deleted: true,
    };
  }

  return {
    getSettings,
    updateSettings,
    createChat,
    listChats,
    getChat,
    streamChat,
    sendMessage,
    answerApproval,
    renameChat,
    deleteChat,
    emitChatEvent,
    eventBus,
  };
}
