import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

function formatMentionToken(mention, type) {
  if (mention && typeof mention === 'object') {
    const raw = mention.token ?? mention.name ?? mention.id ?? '';
    const value = String(raw).trim();
    if (!value) {
      return '';
    }
    if (value.startsWith('@')) {
      return value;
    }
    const prefix = mention.type ?? type;
    if (prefix === 'character' && !value.startsWith('character_')) {
      return `@character_${value}`;
    }
    if (prefix === 'voice' && !value.startsWith('voice_')) {
      return `@voice_${value}`;
    }
    return `@${value}`;
  }

  const value = String(mention ?? '').trim();
  if (!value) {
    return '';
  }
  if (value.startsWith('@')) {
    return value;
  }
  if (type === 'character' && !value.startsWith('character_')) {
    return `@character_${value}`;
  }
  if (type === 'voice' && !value.startsWith('voice_')) {
    return `@voice_${value}`;
  }
  return `@${value}`;
}

function normalizeExpectedPreflight(expected) {
  if (typeof expected === 'string') {
    return { mode: expected.trim() };
  }
  if (expected && typeof expected === 'object') {
    return {
      mode: expected.mode ?? expected.expectedMode ?? null,
      modelLabel: expected.modelLabel ?? expected.model ?? null,
      ratio: expected.ratio ?? null,
      currentMode: expected.currentMode ?? null,
      timeoutMs: expected.timeoutMs,
      waitForWorkflow: Boolean(expected.waitForWorkflow),
    };
  }
  return { mode: null };
}

/**
 * Component Object for the Google Flow workspace composer bar:
 * prompt input, `@`-mentions (character/voice/asset), attachment chips,
 * and pre-flight locked prompt submission.
 */
export class ComposerBar extends BasePage {
  /**
   * Check whether the `Flow Agent` mode toggle (`aria-pressed`) is active.
   * @returns {Promise<boolean | null>}
   */
  async isFlowAgentActive() {
    let toggle = await this.uiOptional('composer.flowAgentToggle');
    if (!toggle && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        toggle = roleBtn;
      }
    }
    if (!toggle || typeof toggle.getAttribute !== 'function') {
      return null;
    }
    const pressed = await toggle.getAttribute('aria-pressed').catch(() => null);
    if (pressed === null) {
      return null;
    }
    return pressed === 'true';
  }

  /**
   * Toggle the `Flow Agent` switch to `enabled` (`true` = Agent mode, `false` = Image/Video mode).
   * @param {boolean} enabled
   * @returns {Promise<boolean>}
   */
  async setFlowAgentMode(enabled) {
    const target = Boolean(enabled);
    let toggle = await this.uiOptional('composer.flowAgentToggle');
    if (!toggle && typeof this.page?.getByRole === 'function') {
      toggle = this.page.getByRole('button', { name: 'Flow Agent' }).first();
    }
    if (!toggle) {
      return false;
    }
    const pressed = typeof toggle.getAttribute === 'function'
      ? await toggle.getAttribute('aria-pressed').catch(() => null)
      : null;
    if ((pressed === 'true') !== target) {
      await toggle.click();
      await this.page?.waitForTimeout?.(250);
    }
    this.setActiveMode(target ? 'Agent' : null);
    return target;
  }

  /**
   * Open the composer settings popover (`Settings trigger` in Image/Video mode,
   * or `Agent settings` when Flow Agent is active).
   * @returns {Promise<void>}
   */
  async openSettings() {
    const isAgent = await this.isFlowAgentActive();
    if (isAgent) {
      const agentBtn = await this.ui('settings.openButton');
      await agentBtn.click();
      return;
    }
    const trigger = await this.uiOptional('composer.settingsTrigger');
    if (trigger) {
      await trigger.click();
      return;
    }
    if (typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Settings trigger' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        await roleBtn.click();
        return;
      }
    }
    const fallback = await this.ui('settings.drawerToggle');
    await fallback.click();
  }

  /**
   * Open the Agent Chat side panel via `Use side panel`.
   * @returns {Promise<void>}
   */
  async openSidePanel() {
    let btn = await this.uiOptional('composer.useSidePanelButton');
    if (!btn && typeof this.page?.getByRole === 'function') {
      btn = this.page.getByRole('button', { name: 'Use side panel' }).first();
    }
    if (btn) {
      await btn.click();
    }
  }

  /**
   * Read the current text value from the composer prompt input.
   * @returns {Promise<string>}
   */
  async getPrompt() {
    const input = await this.ui('composer.promptInput');
    if (typeof input.inputValue === 'function') {
      try {
        return await input.inputValue();
      } catch {
        // Fallback to textContent for contenteditable inputs.
      }
    }
    if (typeof input.textContent === 'function') {
      return ((await input.textContent()) ?? '').trim();
    }
    return '';
  }

  /**
   * Fill the composer prompt input with `prompt`.
   * @param {string} prompt
   * @returns {Promise<string>}
   */
  async setPrompt(prompt) {
    const text = String(prompt ?? '');
    const input = await this.ui('composer.promptInput');
    if (typeof input.fill === 'function') {
      await input.fill(text);
    } else if (typeof input.type === 'function') {
      await input.type(text);
    }
    return text;
  }

  /**
   * Clear the composer prompt input.
   * @returns {Promise<void>}
   */
  async clearPrompt() {
    const input = await this.ui('composer.promptInput');
    if (typeof input.fill === 'function') {
      await input.fill('');
    } else if (typeof input.clear === 'function') {
      await input.clear();
    }
  }

  /**
   * Insert an `@`-mention (character, voice, or asset) into the prompt input,
   * selecting from the mention autocomplete menu when present.
   * @param {string | { type?: string, id?: string, name?: string, token?: string }} mention
   * @param {string} [type='asset'] - 'character' | 'voice' | 'asset'
   * @returns {Promise<string>} Inserted mention token.
   */
  async addMention(mention, type = 'asset') {
    const token = formatMentionToken(mention, type);
    if (!token) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'addMention requires a non-empty mention identifier',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const input = await this.ui('composer.promptInput');
    const query = token.slice(1);

    if (typeof input.click === 'function') {
      await input.click();
    }

    const mentionOption = await this.uiOptional('composer.mentionOption', {
      token,
      query,
      name: query,
      type,
    });

    if (mentionOption && typeof mentionOption.click === 'function') {
      if (typeof input.type === 'function') {
        await input.type(`@${query}`);
      }
      await mentionOption.click();
      const addToPromptBtn = await this.uiOptional('assetPicker.confirmButton', {}, { timeoutMs: 300 });
      if (addToPromptBtn && typeof addToPromptBtn.click === 'function') {
        await addToPromptBtn.click();
      }
      return token;
    }

    if (typeof input.type === 'function' && typeof this.page?.getByRole === 'function') {
      const existingText = await this.getPrompt();
      if (!existingText) {
        await input.type(`@${query}`);
        await this.page?.waitForTimeout?.(250);
        const assetList = await this.uiOptional('assetPicker.assetList', {}, { timeoutMs: 500 });
        if (assetList) {
          const item = await this.uiOptional('assetPicker.assetItem', {
            referenceId: query,
            id: query,
            name: query,
          }, { timeoutMs: 500 });
          if (item && typeof item.click === 'function') {
            await item.click();
            const confirmBtn = await this.uiOptional('assetPicker.confirmButton', {}, { timeoutMs: 500 });
            if (confirmBtn && typeof confirmBtn.click === 'function') {
              await confirmBtn.click();
            }
            return token;
          }
        }
      }
    }

    const existing = await this.getPrompt();
    const nextPrompt = existing ? `${existing.trimEnd()} ${token}` : token;
    await this.setPrompt(nextPrompt);
    return token;
  }

  /**
   * Convenience helper to attach a character `@`-mention.
   * @param {string} characterIdOrName
   * @returns {Promise<string>}
   */
  async attachCharacter(characterIdOrName) {
    return this.addMention(characterIdOrName, 'character');
  }

  /**
   * Convenience helper to attach a voice `@`-mention.
   * @param {string} voiceIdOrName
   * @returns {Promise<string>}
   */
  async attachVoice(voiceIdOrName) {
    return this.addMention(voiceIdOrName, 'voice');
  }

  /**
   * Convenience helper to attach an asset `@`-mention.
   * @param {string} assetIdOrName
   * @returns {Promise<string>}
   */
  async attachAsset(assetIdOrName) {
    return this.addMention(assetIdOrName, 'asset');
  }

  /**
   * List visible attachment chip labels in the composer bar.
   * @returns {Promise<string[]>}
   */
  async getAttachmentChips() {
    const chips = await this.uiOptional('composer.attachmentChips');
    if (!chips) {
      return [];
    }

    if (typeof chips.allInnerTexts === 'function') {
      const texts = await chips.allInnerTexts();
      return texts.map((item) => String(item).trim()).filter(Boolean);
    }

    if (typeof chips.count === 'function' && typeof chips.nth === 'function') {
      const count = await chips.count();
      const labels = [];
      for (let i = 0; i < count; i += 1) {
        const item = chips.nth(i);
        const text = typeof item.innerText === 'function'
          ? await item.innerText()
          : (typeof item.textContent === 'function' ? await item.textContent() : '');
        const trimmed = String(text ?? '').trim();
        if (trimmed) {
          labels.push(trimmed);
        }
      }
      return labels;
    }

    if (typeof chips.textContent === 'function') {
      const text = String((await chips.textContent()) ?? '').trim();
      return text ? [text] : [];
    }

    return [];
  }

  /**
   * Remove an attachment chip by label or asset ID.
   * @param {string} labelOrId
   * @returns {Promise<boolean>}
   */
  async removeAttachmentChip(labelOrId) {
    if (!labelOrId) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'removeAttachmentChip requires a label or id',
        HTTP_STATUS.BAD_REQUEST,
      );
    }
    const removeBtn = await this.ui('composer.removeAttachmentButton', {
      label: labelOrId,
      id: labelOrId,
    });
    await removeBtn.click();
    return true;
  }

  /**
   * Open the AssetPickerModal from the composer attach button.
   * @returns {Promise<void>}
   */
  async openAssetPicker() {
    const attachBtn = await this.ui('composer.attachButton');
    await attachBtn.click();
  }

  /**
   * Submit a prompt after passing the pre-flight credit-spend lock (`assertMode`).
   * Throws `FlowApiError('PREFLIGHT_MISMATCH', ..., 409)` with 0 submit clicks
   * if the active mode, model, or aspect ratio does not match `expected`.
   * @param {string} prompt - Prompt text to submit.
   * @param {string | {
   *   mode?: string,
   *   expectedMode?: string,
   *   model?: string,
   *   modelLabel?: string,
   *   ratio?: string,
   *   currentMode?: string,
   *   timeoutMs?: number,
   *   waitForWorkflow?: boolean,
   * }} expected - Expected mode string or pre-flight options object.
   * @returns {Promise<{ submitted: boolean, mode: string, model: string | null, workflow?: object }>}
   */
  async submitPrompt(prompt, expected) {
    const preflight = normalizeExpectedPreflight(expected);
    if (!preflight.mode) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'submitPrompt requires expected mode for pre-flight credit lock',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    await this.assertMode(preflight.mode, {
      currentMode: preflight.currentMode,
      modelLabel: preflight.modelLabel ?? undefined,
      ratio: preflight.ratio ?? undefined,
      timeoutMs: preflight.timeoutMs,
    });

    if (prompt !== undefined && prompt !== null) {
      await this.setPrompt(prompt);
    }

    const submitButton = await this.ui('composer.submitButton');
    await submitButton.click();

    const result = {
      submitted: true,
      mode: preflight.mode,
      model: preflight.modelLabel ?? null,
    };

    if (preflight.waitForWorkflow) {
      result.workflow = await this.waitForWorkflowStatus();
    }

    return result;
  }
}
