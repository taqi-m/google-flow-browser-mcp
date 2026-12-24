import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const MAX_CHAT_TITLE_LENGTH = 200;
export const APPROVAL_DECISIONS = Object.freeze(['approve', 'always', 'reject']);

const DECISION_CONTROL_KEYS = Object.freeze({
  approve: 'agentChat.approveButton',
  always: 'agentChat.alwaysApproveButton',
  reject: 'agentChat.rejectButton',
});

function normalizeChatEntry(entry, index = 0) {
  if (!entry) {
    return null;
  }
  if (typeof entry === 'string') {
    return {
      chatId: entry,
      title: null,
      updatedAt: null,
      raw: entry,
    };
  }
  if (!Array.isArray(entry) && typeof entry === 'object') {
    const chatId = entry.chatId ?? entry.threadId ?? entry.id ?? null;
    if (!chatId) {
      return null;
    }
    return {
      chatId: String(chatId),
      title: entry.title ?? entry.name ?? null,
      updatedAt: entry.updatedAt ?? entry.timestamp ?? null,
      raw: entry,
    };
  }
  if (Array.isArray(entry)) {
    const chatId = typeof entry[0] === 'string' ? entry[0] : `chat_${index + 1}`;
    const title = typeof entry[1] === 'string' ? entry[1] : null;
    return {
      chatId,
      title,
      updatedAt: null,
      raw: entry,
    };
  }
  return null;
}

function normalizeWebChannelTurnEvent(chunkEvent) {
  const chunk = chunkEvent?.chunk ?? chunkEvent;
  const timestamp = chunkEvent?.timestamp ?? Date.now();

  if (!chunk || typeof chunk !== 'object') {
    return {
      type: 'message',
      data: chunk,
      timestamp,
    };
  }

  if (chunk.approvalRequired || chunk.type === 'approval_required') {
    return {
      type: 'approval_required',
      data: chunk,
      timestamp,
    };
  }

  if (chunk.toolCall || chunk.type === 'tool_call') {
    return {
      type: 'tool_call',
      data: chunk,
      timestamp,
    };
  }

  if (chunk.turnEnd || chunk.done || chunk.type === 'turn_end') {
    return {
      type: 'turn_end',
      data: chunk,
      timestamp,
    };
  }

  if (chunk.error || chunk.type === 'error') {
    return {
      type: 'error',
      data: chunk,
      timestamp,
    };
  }

  return {
    type: chunk.type ?? 'message',
    data: chunk,
    timestamp,
  };
}

/**
 * Component Object for the Google Flow Agent Chat Panel:
 * chat thread list/create/rename/delete, live turn streaming observer,
 * and pre-flight locked credit-spend approval actions (`approve` | `always` | `reject`).
 */
export class AgentChatPanel extends BasePage {
  /**
   * Open the Agent Chat side panel via `Use side panel` if it is not already visible.
   * @returns {Promise<boolean>}
   */
  async openPanel() {
    const historyBtn = await this.uiOptional('agentChat.historyButton', {}, { timeoutMs: 400 });
    if (historyBtn) {
      return true;
    }

    if (typeof this.page?.getByRole === 'function') {
      const flowAgentBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
      if (await flowAgentBtn.isVisible().catch(() => false)) {
        const pressed = await flowAgentBtn.getAttribute('aria-pressed').catch(() => null);
        if (pressed !== 'true') {
          await flowAgentBtn.click();
          await this.page?.waitForTimeout?.(400);
        }
      }
    }

    let toggle = await this.uiOptional('agentChat.panelToggle', {}, { timeoutMs: 1500 });
    if (!toggle && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Use side panel' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        toggle = roleBtn;
      }
    }
    if (!toggle) {
      return false;
    }
    await toggle.click();
    await this.page?.waitForTimeout?.(300);
    return true;
  }

  /**
   * Close the Agent Chat side panel via `Close`.
   * @returns {Promise<boolean>}
   */
  async closePanel() {
    let closeBtn = await this.uiOptional('agentChat.closeButton', {}, { timeoutMs: 500 });
    if (!closeBtn && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Close' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        closeBtn = roleBtn;
      }
    }
    if (!closeBtn) {
      return false;
    }
    await closeBtn.click();
    await this.page?.waitForTimeout?.(200);
    return true;
  }

  /**
   * List agent chat threads from captured sniffer payloads (newest first).
   * @param {object} [options={}]
   * @param {boolean} [options.openPanel=false]
   * @param {string} [options.rpcId='HTrJv']
   * @returns {Promise<Array<{ chatId: string, title: string | null, updatedAt: string | number | null }>>}
   */
  async listChats(options = {}) {
    if (options.openPanel) {
      await this.openPanel();
    }

    const latest = this.getLatestRpc(options.rpcId ?? 'HTrJv');
    const payload = latest?.payload;
    if (!payload) {
      return [];
    }

    const candidates = Array.isArray(payload)
      ? payload
      : (Array.isArray(payload.chats) ? payload.chats
        : (Array.isArray(payload.threads) ? payload.threads : []));

    const chats = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const parsed = normalizeChatEntry(candidates[i], i);
      if (parsed) {
        chats.push(parsed);
      }
    }
    return chats;
  }

  /**
   * Create a new Agent chat thread, optionally sending an initial message.
   * @param {object} [options={}]
   * @param {string} [options.prompt]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<{ chatId: string | null, created: boolean }>}
   */
  async createChat(options = {}) {
    if (typeof this.page?.getByRole === 'function') {
      const flowAgentBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
      if (await flowAgentBtn.isVisible().catch(() => false)) {
        const pressed = await flowAgentBtn.getAttribute('aria-pressed').catch(() => null);
        if (pressed !== 'true') {
          await flowAgentBtn.click();
          await this.page?.waitForTimeout?.(500);
        }
      }
    }

    let newChatBtn = await this.uiOptional('agentChat.newChatButton', {}, { timeoutMs: 1000 });
    if (!newChatBtn) {
      let historyBtn = await this.uiOptional('agentChat.historyButton', {}, { timeoutMs: 1000 });
      if (!historyBtn) {
        await this.openPanel();
        historyBtn = await this.uiOptional('agentChat.historyButton', {}, { timeoutMs: 1500 });
      }
      if (historyBtn) {
        await historyBtn.click();
        newChatBtn = await this.ui('agentChat.newChatButton', {}, { timeoutMs: options.timeoutMs });
      }
    }
    if (newChatBtn) {
      await newChatBtn.click();
    } else {
      const existingInput = await this.uiOptional('agentChat.messageInput', {}, { timeoutMs: 2000 });
      if (!existingInput) {
        newChatBtn = await this.ui('agentChat.newChatButton', {}, { timeoutMs: options.timeoutMs });
        await newChatBtn.click();
      }
    }

    if (options.prompt) {
      await this.sendTurn(options.prompt, options);
    }

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error creating chat: ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    const chats = await this.listChats(options);
    return {
      chatId: chats[0]?.chatId ?? null,
      created: true,
    };
  }

  /**
   * Select an existing Agent chat thread by ID.
   * @param {string} chatId
   * @param {object} [options={}]
   * @returns {Promise<{ chatId: string, opened: boolean }>}
   */
  async openChat(chatId, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const threadItem = await this.ui('agentChat.threadItem', { chatId }, { timeoutMs: options.timeoutMs });
    await threadItem.click();

    return {
      chatId,
      opened: true,
    };
  }

  /**
   * Rename an Agent chat thread (enforces `<= 200` character limit).
   * @param {string} chatId
   * @param {string} title
   * @param {object} [options={}]
   * @returns {Promise<{ chatId: string, title: string }>}
   */
  async renameChat(chatId, title, options = {}) {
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

    let menuBtn = await this.uiOptional('agentChat.threadMenuButton', { chatId });
    if (!menuBtn) {
      const historyBtn = await this.uiOptional('agentChat.historyButton', {}, { timeoutMs: 500 });
      if (historyBtn) {
        await historyBtn.click();
        menuBtn = await this.uiOptional('agentChat.threadMenuButton', { chatId });
      }
    }
    if (menuBtn) {
      await menuBtn.click();
    }

    const renameBtn = await this.ui('agentChat.renameButton', { chatId }, { timeoutMs: options.timeoutMs });
    await renameBtn.click();

    const renameInput = await this.ui('agentChat.renameInput', { chatId }, { timeoutMs: options.timeoutMs });
    await renameInput.fill(normalizedTitle);

    const confirmBtn = await this.uiOptional('agentChat.confirmRenameButton', { chatId });
    if (confirmBtn) {
      await confirmBtn.click();
    } else if (typeof this.page.keyboard?.press === 'function') {
      await this.page.keyboard.press('Enter');
    }

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error renaming chat "${chatId}": ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    return {
      chatId,
      title: normalizedTitle,
    };
  }

  /**
   * Delete an Agent chat thread (keeps generated project media intact).
   * @param {string} chatId
   * @param {object} [options={}]
   * @returns {Promise<{ chatId: string, deleted: boolean }>}
   */
  async deleteChat(chatId, options = {}) {
    if (!chatId || typeof chatId !== 'string') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'chatId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    let menuBtn = await this.uiOptional('agentChat.threadMenuButton', { chatId });
    if (!menuBtn) {
      const historyBtn = await this.uiOptional('agentChat.historyButton', {}, { timeoutMs: 500 });
      if (historyBtn) {
        await historyBtn.click();
        menuBtn = await this.uiOptional('agentChat.threadMenuButton', { chatId });
      }
    }
    if (menuBtn) {
      await menuBtn.click();
    }

    const deleteBtn = await this.ui('agentChat.deleteButton', { chatId }, { timeoutMs: options.timeoutMs });
    await deleteBtn.click();

    const confirmBtn = await this.uiOptional('agentChat.confirmDeleteButton', { chatId });
    if (confirmBtn) {
      await confirmBtn.click();
    }

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error deleting chat "${chatId}": ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    return {
      chatId,
      deleted: true,
    };
  }

  /**
   * Send a user message turn in the active Agent chat.
   * @param {string} message
   * @param {object} [options={}]
   * @returns {Promise<{ sent: boolean, message: string }>}
   */
  async sendTurn(message, options = {}) {
    if (!message || typeof message !== 'string' || !message.trim()) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'Message must be a non-empty string',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const input = (await this.uiOptional('agentChat.messageInput', {}, { timeoutMs: options.timeoutMs }))
      ?? (await this.ui('composer.promptInput', {}, { timeoutMs: options.timeoutMs }));
    await input.fill(message);

    const sendBtn = (await this.uiOptional('agentChat.sendButton', {}, { timeoutMs: options.timeoutMs }))
      ?? (await this.ui('composer.submitButton', {}, { timeoutMs: options.timeoutMs }));
    await sendBtn.click();

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error sending agent turn: ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    return {
      sent: true,
      message,
    };
  }

  /**
   * Capture baseline DOM counts before sending a turn so completion/error can be detected.
   * @returns {Promise<{ goodCount: number, errorCount: number }>}
   */
  async snapshotTurnState() {
    let goodCount = 0;
    let errorCount = 0;
    try {
      if (typeof this.page?.getByRole === 'function') {
        goodCount = await this.page.getByRole('button', { name: 'Good response' }).count();
      }
      if (typeof this.page?.getByText === 'function') {
        errorCount = await this.page.getByText('Something went wrong. Please try again.').count();
      }
    } catch {
      // Ignore transient DOM query errors during baseline capture.
    }
    return { goodCount, errorCount };
  }

  /**
   * Wait for an active Agent turn in the Flow UI to reach approval_required, error, or turn_end.
   * @param {object} [options={}]
   * @param {{ goodCount?: number, errorCount?: number }} [options.baseline]
   * @param {number} [options.timeoutMs=120000]
   * @returns {Promise<{ status: 'approval_required' | 'error' | 'turn_end', message?: string, timedOut?: boolean }>}
   */
  async waitForTurnResult(options = {}) {
    const timeoutMs = options.timeoutMs ?? 120000;
    const baseline = options.baseline ?? { goodCount: 0, errorCount: 0 };
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const approveBtn = await this.uiOptional('agentChat.approveButton', {}, { timeoutMs: 100 });
      if (approveBtn) {
        return { status: 'approval_required' };
      }

      const errToast = await this.readError();
      if (errToast) {
        return { status: 'error', message: errToast.text };
      }

      try {
        if (typeof this.page?.getByText === 'function') {
          const errCount = await this.page.getByText('Something went wrong. Please try again.').count();
          if (errCount > (baseline.errorCount ?? 0)) {
            return {
              status: 'error',
              message: 'Flow Agent returned: Something went wrong. Please try again.',
            };
          }
        }
        if (typeof this.page?.getByRole === 'function') {
          const goodCount = await this.page.getByRole('button', { name: 'Good response' }).count();
          if (goodCount > (baseline.goodCount ?? 0)) {
            return { status: 'turn_end' };
          }
        }
      } catch {
        // Ignore transient DOM query errors while polling.
      }

      if (typeof this.page?.waitForTimeout === 'function') {
        await this.page.waitForTimeout(500);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    return { status: 'turn_end', timedOut: true };
  }

  /**
   * Return normalized turn events captured so far from WebChannel chunks.
   * @returns {Array<{ type: string, data: unknown, timestamp: number }>}
   */
  getTurns() {
    return this.sniffer.getWebChannelChunks().map((entry) => normalizeWebChannelTurnEvent(entry));
  }

  /**
   * Observe live WebChannel turn chunks and media URL emissions from `NetworkSniffer`.
   * Returns an unsubscribe function.
   * @param {(event: { type: string, data: unknown, timestamp: number }) => void} onEvent
   * @returns {() => void}
   */
  observeLiveTurns(onEvent) {
    if (typeof onEvent !== 'function') {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        'observeLiveTurns requires an onEvent callback',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const handleChunk = (chunkEvent) => {
      onEvent(normalizeWebChannelTurnEvent(chunkEvent));
    };

    const handleMedia = (mediaEvent) => {
      onEvent({
        type: 'media',
        data: mediaEvent,
        timestamp: mediaEvent?.timestamp ?? Date.now(),
      });
    };

    this.sniffer.on('webchannel:chunk', handleChunk);
    this.sniffer.on('media:url', handleMedia);

    return () => {
      this.sniffer.off('webchannel:chunk', handleChunk);
      this.sniffer.off('media:url', handleMedia);
    };
  }

  /**
   * Answer a pending Agent credit-spend approval prompt (`approve` | `always` | `reject`).
   * Enforces the pre-flight credit lock before clicking `Approve` or `Always`.
   * @param {'approve' | 'always' | 'reject'} decision
   * @param {object} [options={}]
   * @param {string} [options.expectedMode='Agent']
   * @param {string} [options.currentMode]
   * @param {string} [options.modelLabel]
   * @param {string} [options.ratio]
   * @param {number} [options.timeoutMs]
   * @returns {Promise<{ decision: string, answered: boolean }>}
   */
  async answerApproval(decision, options = {}) {
    const normalized = typeof decision === 'string' ? decision.trim().toLowerCase() : '';
    if (!APPROVAL_DECISIONS.includes(normalized)) {
      throw new FlowApiError(
        'VALIDATION_ERROR',
        `Invalid approval decision "${decision}"; expected one of: ${APPROVAL_DECISIONS.join(', ')}`,
        HTTP_STATUS.BAD_REQUEST,
        { decision, allowed: APPROVAL_DECISIONS },
      );
    }

    if (normalized === 'approve' || normalized === 'always') {
      await this.assertMode(options.expectedMode ?? 'Agent', {
        currentMode: options.currentMode,
        modelLabel: options.modelLabel,
        ratio: options.ratio,
        timeoutMs: options.timeoutMs,
      });
    }

    const controlKey = DECISION_CONTROL_KEYS[normalized];
    const button = await this.ui(controlKey, {}, { timeoutMs: options.timeoutMs });
    await button.click();

    const errToast = await this.readError();
    if (errToast) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        `Flow error answering approval (${normalized}): ${errToast.text}`,
        HTTP_STATUS.INTERNAL_ERROR,
        { screenshotPath: errToast.screenshotPath },
      );
    }

    return {
      decision: normalized,
      answered: true,
    };
  }
}
