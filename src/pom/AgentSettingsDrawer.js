import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { BasePage } from './BasePage.js';

export const VALID_MODES = Object.freeze(['Image', 'Video', 'Agent']);
export const VALID_APPROVALS = Object.freeze(['ask', 'auto']);
export const VALID_THINKING_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const VALID_IMAGE_RESOLUTIONS = Object.freeze(['1K', '2K']);
export const MAX_AGENT_INSTRUCTIONS = 3;

export const ASPECT_RATIO_LABELS = Object.freeze({
  '8:1': '8:1 Wide banner',
  '4:1': '4:1 Panoramic',
  '21:9': '21:9 Cinematic',
  '16:9': '16:9 Widescreen',
  '3:2': '3:2 Photo',
  '4:3': '4:3 TV',
  '5:4': '5:4 Print',
  '1:8': '1:8 Skyscraper',
  '1:4': '1:4 Tall banner',
  '9:16': '9:16 Stories',
  '2:3': '2:3 Poster',
  '3:4': '3:4 Portrait',
  '4:5': '4:5 Social',
  '1:1': '1:1 Profile',
});
export const VALID_ASPECT_RATIOS = Object.freeze(Object.keys(ASPECT_RATIO_LABELS));

const IMAGE_RESOLUTION_LABELS = Object.freeze({
  '1K': '1k',
  '2K': '2k',
});

const THINKING_LEVEL_LABELS = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
});

const MODEL_SLUG_TO_LABEL = Object.freeze({
  'nano-banana-pro': 'Nano Banana Pro',
  'nano-banana-2-lite': 'Nano Banana 2 Lite',
  'nano-banana-2': 'Nano Banana 2.1',
  'nano-banana-2.1': 'Nano Banana 2.1',
  'nano-banana-3': 'Nano Banana 3',
  'omni-flash': 'Omni 1.2 Flash',
  'omni-1.2': 'Omni 1.2 Flash',
  'omni-1.2-flash': 'Omni 1.2 Flash',
  'omni-1.1-flash': 'Omni 1.1 Flash',
  'veo-3.1-lite': 'Veo 3.1 - Lite',
  'veo-3.1-fast': 'Veo 3.1 - Fast',
  'veo-3.1-quality': 'Veo 3.1 - Quality',
});

function resolveModelLabel(modelOrSlug) {
  const raw = String(modelOrSlug ?? '').trim();
  return MODEL_SLUG_TO_LABEL[raw.toLowerCase()] ?? raw;
}

function parseDefaultsSummary(text) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  const match = cleaned.match(
    /(?:Image|Video)\s*defaults\s*(.+?),\s*([^,]+),\s*(\d+)\s+outputs?(?:,\s*(1k|2k))?/i,
  );
  if (!match) {
    return null;
  }
  const parsed = {
    model: match[1].replace(/^[\u{1F300}-\u{1FAFF}\s]+/u, '').trim(),
    aspectRatio: match[2].trim(),
    count: Number(match[3]),
  };
  if (match[4]) {
    parsed.resolution = match[4].toUpperCase();
  }
  return parsed;
}

function normalizeMode(mode) {
  const normalized = VALID_MODES.find(
    (candidate) => candidate.toLowerCase() === String(mode ?? '').trim().toLowerCase(),
  );
  if (!normalized) {
    throw new FlowApiError(
      'BAD_REQUEST',
      `Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(', ')}`,
      HTTP_STATUS.BAD_REQUEST,
      { mode },
    );
  }
  return normalized;
}

function normalizeApproval(approval) {
  const normalized = String(approval ?? '').trim().toLowerCase();
  if (!VALID_APPROVALS.includes(normalized)) {
    throw new FlowApiError(
      'BAD_REQUEST',
      `Invalid approval "${approval}". Expected "ask" or "auto"`,
      HTTP_STATUS.BAD_REQUEST,
      { approval },
    );
  }
  return normalized;
}

/**
 * Component Object for the Google Flow generation & Agent settings drawer:
 * mode (Image/Video/Agent), approval ('ask' | 'auto'), instructions (<= 3),
 * and model / ratio / count / duration / thinking controls.
 */
export class AgentSettingsDrawer extends BasePage {
  /**
   * Check whether the settings drawer is currently open.
   * @returns {Promise<boolean>}
   */
  async isOpen() {
    const drawer = await this.uiOptional('settings.drawer');
    if (drawer) {
      if (typeof drawer.isVisible === 'function') {
        try {
          if (await drawer.isVisible()) {
            return true;
          }
        } catch {
          // continue checking sub-panel headings
        }
      } else {
        return true;
      }
    }
    if (typeof this.page?.getByRole === 'function') {
      for (const name of ['Agent settings', 'Image defaults', 'Video defaults']) {
        try {
          if (await this.page.getByRole('heading', { name }).first().isVisible()) {
            return true;
          }
        } catch {
          // ignore
        }
      }
    }
    return false;
  }

  /**
   * Open the settings drawer if it is not already open.
   * @returns {Promise<boolean>}
   */
  async open() {
    if (await this.isOpen()) {
      return true;
    }
    if (typeof this.page?.getByRole === 'function') {
      const agentSettingsBtn = this.page.getByRole('button', { name: 'Agent settings' }).first();
      const agentVisible = await agentSettingsBtn.isVisible().catch(() => false);
      if (!agentVisible) {
        const flowAgentBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
        if (await flowAgentBtn.isVisible().catch(() => false)) {
          const pressed = await flowAgentBtn.getAttribute('aria-pressed').catch(() => null);
          if (pressed !== 'true') {
            await flowAgentBtn.click();
          }
          await agentSettingsBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        }
      }
    }
    const toggle = await this.ui('settings.drawerToggle', {}, { skipVerifyOpen: true });
    await toggle.click();
    await this.page?.waitForTimeout?.(350);
    return true;
  }

  /**
   * Close the settings drawer if it is open.
   * @returns {Promise<boolean>}
   */
  async close() {
    if (!(await this.isOpen())) {
      return false;
    }
    const closeBtn = await this.uiOptional('settings.drawerClose');
    if (closeBtn) {
      await closeBtn.click();
    } else {
      const toggle = await this.ui('settings.drawerToggle', {}, { skipVerifyOpen: true });
      await toggle.click();
    }
    if (typeof this.page?.waitForTimeout === 'function') {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        await this.page.waitForTimeout(150);
        if (!(await this.isOpen())) {
          break;
        }
      }
    }
    return true;
  }

  /**
   * Switch generation mode (`Image`, `Video`, or `Agent`) and update tracked mode.
   * @param {'Image' | 'Video' | 'Agent'} mode
   * @returns {Promise<string>}
   */
  async setMode(mode) {
    const normalized = normalizeMode(mode);
    let option = await this.uiOptional('settings.modeOption', { mode: normalized });

    if (!option && (normalized === 'Image' || normalized === 'Video') && typeof this.page?.getByRole === 'function') {
      const settingsTrigger = this.page.getByRole('button', { name: 'Settings trigger' }).first();
      const flowAgentBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
      const historyBtn = this.page.getByRole('button', { name: 'Open session history' }).first();

      let triggerVisible = await settingsTrigger.isVisible().catch(() => false);
      let agentBtnVisible = await flowAgentBtn.isVisible().catch(() => false);
      let historyVisible = await historyBtn.isVisible().catch(() => false);

      if (!triggerVisible && !agentBtnVisible && !historyVisible && typeof settingsTrigger.waitFor === 'function') {
        await Promise.race([
          settingsTrigger.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {}),
          flowAgentBtn.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {}),
          historyBtn.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {}),
        ]);
        triggerVisible = await settingsTrigger.isVisible().catch(() => false);
        agentBtnVisible = await flowAgentBtn.isVisible().catch(() => false);
        historyVisible = await historyBtn.isVisible().catch(() => false);
      }

      if (!triggerVisible) {
        if (!agentBtnVisible && historyVisible) {
          const closeBtn = this.page.getByRole('button', { name: 'Close' }).first();
          await closeBtn.click().catch(() => {});
          await this.page?.waitForTimeout?.(300);
        }
        if (await flowAgentBtn.isVisible().catch(() => false)) {
          const pressed = await flowAgentBtn.getAttribute('aria-pressed').catch(() => null);
          if (pressed === 'true') {
            await flowAgentBtn.click();
            await this.page?.waitForTimeout?.(300);
          }
        }
      }
      if (await settingsTrigger.isVisible().catch(() => false)) {
        await settingsTrigger.click();
        await this.page?.waitForTimeout?.(300);
      }
      option = await this.uiOptional('settings.modeOption', { mode: normalized });
    }

    if (!option && normalized === 'Agent') {
      let flowAgentBtn = await this.uiOptional('composer.flowAgentToggle');
      if (!flowAgentBtn && typeof this.page?.getByRole === 'function') {
        const roleBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
        if (await roleBtn.isVisible().catch(() => false)) {
          flowAgentBtn = roleBtn;
        }
      }
      if (flowAgentBtn) {
        const pressed = typeof flowAgentBtn.getAttribute === 'function'
          ? await flowAgentBtn.getAttribute('aria-pressed').catch(() => null)
          : null;
        if (pressed !== 'true') {
          await flowAgentBtn.click();
          await this.page?.waitForTimeout?.(300);
        }
        this.setActiveMode('Agent');
        return 'Agent';
      }
    }

    if (!option) {
      option = await this.ui('settings.modeOption', { mode: normalized });
    }
    await option.click();
    this.setActiveMode(normalized);
    return normalized;
  }

  /**
   * Open the Image/Video Mode Settings Popover (`Settings trigger`) with Flow Agent disabled.
   * @returns {Promise<boolean>}
   */
  async openModeSettings() {
    let flowAgentBtn = await this.uiOptional('composer.flowAgentToggle');
    if (!flowAgentBtn && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Flow Agent' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        flowAgentBtn = roleBtn;
      }
    }
    if (flowAgentBtn && typeof flowAgentBtn.getAttribute === 'function') {
      const pressed = await flowAgentBtn.getAttribute('aria-pressed').catch(() => null);
      if (pressed === 'true') {
        await flowAgentBtn.click();
        await this.page?.waitForTimeout?.(300);
      }
    }

    let trigger = await this.uiOptional('composer.settingsTrigger');
    if (!trigger && typeof this.page?.getByRole === 'function') {
      const roleBtn = this.page.getByRole('button', { name: 'Settings trigger' }).first();
      if (await roleBtn.isVisible().catch(() => false)) {
        trigger = roleBtn;
      }
    }
    if (!trigger) {
      return false;
    }
    await trigger.click();
    await this.page?.waitForTimeout?.(250);
    return true;
  }

  /**
   * Toggle the `Use memory` switch inside Agent settings.
   * @param {boolean} enabled
   * @returns {Promise<boolean>}
   */
  async setUseMemory(enabled) {
    const target = Boolean(enabled);
    await this.open();
    let sw = await this.uiOptional('settings.useMemorySwitch');
    if (!sw && typeof this.page?.getByRole === 'function') {
      sw = this.page.getByRole('switch', { name: 'Use memory' }).first();
    }
    if (!sw) {
      return false;
    }
    const checked = typeof sw.isChecked === 'function'
      ? await sw.isChecked().catch(() => false)
      : (typeof sw.getAttribute === 'function'
        ? (await sw.getAttribute('aria-checked').catch(() => null)) === 'true'
        : false);
    if (checked !== target) {
      await sw.click();
    }
    return target;
  }

  /**
   * Set the Agent credit-spend approval mode (`'ask'` or `'auto'`).
   * @param {'ask' | 'auto'} approval
   * @returns {Promise<'ask' | 'auto'>}
   */
  async setApproval(approval) {
    const normalized = normalizeApproval(approval);
    await this.open();
    const approvalLabel = normalized === 'ask' ? 'Always' : 'Never';
    const option = await this.ui('settings.approvalOption', {
      approval: normalized,
      approvalLabel,
    });
    const alreadyChecked = typeof option.isChecked === 'function'
      ? await option.isChecked().catch(() => false)
      : false;
    if (!alreadyChecked) {
      await option.click();
    }
    return normalized;
  }

  /**
   * Set custom Agent instructions (enforces `instructions.length <= 3`).
   * @param {string[]} instructions
   * @returns {Promise<string[]>}
   */
  async setInstructions(instructions) {
    if (!Array.isArray(instructions)) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'instructions must be an array of strings',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (instructions.length > MAX_AGENT_INSTRUCTIONS) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Agent instructions cannot exceed ${MAX_AGENT_INSTRUCTIONS} items (received ${instructions.length})`,
        HTTP_STATUS.BAD_REQUEST,
        { count: instructions.length, max: MAX_AGENT_INSTRUCTIONS },
      );
    }

    const normalized = instructions.map((item) => String(item ?? '').trim());
    await this.open();

    // Flow's Memory list prepends each newly added card at index 0 and debounces saves.
    // Clear existing entries, then add in reverse order so final DOM order matches `normalized`.
    const deleteBtn = typeof this.page?.getByRole === 'function'
      ? this.page.getByRole('button', { name: 'Delete memory' })
      : await this.uiOptional('settings.deleteInstructionButton');
    if (deleteBtn && typeof deleteBtn.count === 'function') {
      let remaining = await deleteBtn.count();
      let retries = 0;
      while (remaining > 0) {
        await deleteBtn.first().click();
        await this.page?.waitForTimeout?.(500);
        const nextRemaining = await deleteBtn.count();
        if (nextRemaining >= remaining) {
          retries += 1;
          if (retries >= 3) {
            break;
          }
        } else {
          retries = 0;
        }
        remaining = nextRemaining;
      }
    }

    const isLivePlaywright = typeof this.page?.getByRole === 'function';
    const ordered = isLivePlaywright ? [...normalized].reverse() : normalized;

    for (let index = 0; index < ordered.length; index += 1) {
      let input = isLivePlaywright
        ? this.page.getByRole('textbox', { name: 'Memory description' })
        : await this.uiOptional('settings.instructionInput', { index });

      const existingCount = input && typeof input.count === 'function'
        ? await input.count()
        : (input ? index + 1 : 0);

      if (isLivePlaywright || !input || index >= existingCount) {
        const addBtn = await this.uiOptional('settings.addInstructionButton');
        if (addBtn) {
          await addBtn.click();
          await this.page?.waitForTimeout?.(250);
        }
        input = isLivePlaywright
          ? this.page.getByRole('textbox', { name: 'Memory description' })
          : await this.ui('settings.instructionInput', { index });
      }

      const targetInput = typeof input.first === 'function' && isLivePlaywright
        ? input.first()
        : input;
      if (typeof targetInput.fill === 'function') {
        await targetInput.fill(ordered[index]);
      } else if (typeof targetInput.type === 'function') {
        await targetInput.type(ordered[index]);
      }
      if (isLivePlaywright) {
        await this.page?.waitForTimeout?.(1200);
      }
    }

    return normalized;
  }

  /**
   * Select a generation model by UI label.
   * @param {string} modelLabel
   * @returns {Promise<string>}
   */
  async setModel(modelLabel) {
    if (!modelLabel || typeof modelLabel !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'setModel requires a non-empty modelLabel',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const label = resolveModelLabel(modelLabel);
    const trigger = await this.uiOptional('settings.modelSelect');
    if (trigger) {
      await trigger.click();
    }

    const option = await this.ui('settings.modelOption', { modelLabel: label });
    await option.click();
    return label;
  }

  /**
   * Select an aspect ratio option (e.g. `'16:9'`, `'9:16'`, `'1:1'`).
   * @param {string} ratio
   * @returns {Promise<string>}
   */
  async setRatio(ratio) {
    if (!ratio || typeof ratio !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'setRatio requires a non-empty ratio',
        HTTP_STATUS.BAD_REQUEST,
      );
    }
    const value = ratio.trim();
    const ratioLabel = ASPECT_RATIO_LABELS[value] ?? value;
    const trigger = await this.uiOptional('settings.ratioSelect');
    if (trigger) {
      await trigger.click();
    }
    const option = await this.ui('settings.ratioOption', { ratio: value, ratioLabel });
    await option.click();
    return value;
  }

  /**
   * Select the output count (1-4).
   * @param {number} count
   * @returns {Promise<number>}
   */
  async setCount(count) {
    const parsed = Number(count);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 4) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Invalid count "${count}". Expected an integer between 1 and 4`,
        HTTP_STATUS.BAD_REQUEST,
        { count },
      );
    }
    const option = await this.ui('settings.countOption', { count: String(parsed) });
    await option.click();
    return parsed;
  }

  /**
   * Select or set video duration in seconds.
   * @param {number} duration
   * @returns {Promise<number>}
   */
  async setDuration(duration) {
    const parsed = Number(duration);
    if (!Number.isFinite(parsed) || parsed < 1) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Invalid duration "${duration}". Expected a positive number of seconds`,
        HTTP_STATUS.BAD_REQUEST,
        { duration },
      );
    }
    const option = await this.uiOptional('settings.durationOption', { duration: String(parsed) });
    if (option) {
      await option.click();
    }
    return parsed;
  }

  /**
   * Select or set thinking level (`'low'`, `'medium'`, or `'high'`).
   * @param {string | number} thinkingLevel
   * @returns {Promise<'low' | 'medium' | 'high'>}
   */
  async setThinking(thinkingLevel) {
    const normalized = String(thinkingLevel ?? '').trim().toLowerCase();
    if (!VALID_THINKING_LEVELS.includes(normalized)) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Invalid thinkingLevel "${thinkingLevel}". Expected one of: ${VALID_THINKING_LEVELS.join(', ')}`,
        HTTP_STATUS.BAD_REQUEST,
        { thinkingLevel },
      );
    }
    const thinkingLabel = THINKING_LEVEL_LABELS[normalized];
    const option = await this.ui('settings.thinkingOption', {
      thinking: normalized,
      thinkingLabel,
    });
    await option.click();
    return normalized;
  }

  /**
   * Select or set image resolution (`'1K'` or `'2K'`).
   * @param {string} resolution
   * @returns {Promise<'1K' | '2K'>}
   */
  async setResolution(resolution) {
    const normalized = String(resolution ?? '').trim().toUpperCase();
    if (!VALID_IMAGE_RESOLUTIONS.includes(normalized)) {
      throw new FlowApiError(
        'BAD_REQUEST',
        `Invalid resolution "${resolution}". Expected one of: ${VALID_IMAGE_RESOLUTIONS.join(', ')}`,
        HTTP_STATUS.BAD_REQUEST,
        { resolution },
      );
    }
    const resolutionLabel = IMAGE_RESOLUTION_LABELS[normalized];
    const option = await this.ui('settings.resolutionOption', {
      resolution: normalized,
      resolutionLabel,
    });
    await option.click();
    return normalized;
  }

  /**
   * Apply defaults inside a sub-panel (`imageDefaults` or `videoDefaults`) and return to drawer.
   * @param {'settings.imageDefaultsButton' | 'settings.videoDefaultsButton'} buttonKey
   * @param {object} defaults
   * @returns {Promise<object>}
   */
  async applyDefaultsSubpanel(buttonKey, defaults = {}) {
    await this.open();
    const openSubBtn = await this.ui(buttonKey);
    await openSubBtn.click();
    await this.page?.waitForTimeout?.(350);

    const result = {};
    try {
      const model = defaults.modelLabel ?? defaults.model;
      if (model !== undefined) {
        result.model = await this.setModel(model);
      }
      const ratio = defaults.aspectRatio ?? defaults.ratio;
      if (ratio !== undefined) {
        result.aspectRatio = await this.setRatio(ratio);
      }
      if (defaults.count !== undefined) {
        result.count = await this.setCount(defaults.count);
      }
      if (defaults.duration !== undefined) {
        result.duration = await this.setDuration(defaults.duration);
      }
      if (defaults.resolution !== undefined) {
        result.resolution = await this.setResolution(defaults.resolution);
      }
      const thinking = defaults.thinkingLevel ?? defaults.thinking;
      if (thinking !== undefined) {
        result.thinkingLevel = await this.setThinking(thinking);
      }
      await this.page?.waitForTimeout?.(450);
    } finally {
      const backBtn = await this.uiOptional('settings.drawerClose');
      if (backBtn) {
        await backBtn.click();
        await this.page?.waitForTimeout?.(350);
      }
    }
    return result;
  }

  /**
   * Apply multiple settings fields atomically after upfront validation.
   * @param {object} [settings={}]
   * @param {'Image' | 'Video' | 'Agent'} [settings.mode]
   * @param {'ask' | 'auto'} [settings.approval]
   * @param {string[]} [settings.instructions]
   * @param {object} [settings.imageDefaults]
   * @param {object} [settings.videoDefaults]
   * @param {string} [settings.model]
   * @param {string} [settings.modelLabel]
   * @param {string} [settings.ratio]
   * @param {number} [settings.count]
   * @param {number} [settings.duration]
   * @param {string | number} [settings.thinking]
   * @returns {Promise<object>}
   */
  async applySettings(settings = {}) {
    if (settings.mode !== undefined) {
      normalizeMode(settings.mode);
    }
    if (settings.approval !== undefined) {
      normalizeApproval(settings.approval);
    }
    if (settings.instructions !== undefined) {
      if (!Array.isArray(settings.instructions)) {
        throw new FlowApiError(
          'BAD_REQUEST',
          'instructions must be an array of strings',
          HTTP_STATUS.BAD_REQUEST,
        );
      }
      if (settings.instructions.length > MAX_AGENT_INSTRUCTIONS) {
        throw new FlowApiError(
          'LIMIT_EXCEEDED',
          `Agent instructions cannot exceed ${MAX_AGENT_INSTRUCTIONS} items (received ${settings.instructions.length})`,
          HTTP_STATUS.BAD_REQUEST,
          { count: settings.instructions.length, max: MAX_AGENT_INSTRUCTIONS },
        );
      }
    }

    const applied = {};
    if (settings.mode !== undefined) {
      applied.mode = await this.setMode(settings.mode);
    }
    if (settings.approval !== undefined) {
      applied.approval = await this.setApproval(settings.approval);
    }
    if (settings.instructions !== undefined) {
      applied.instructions = await this.setInstructions(settings.instructions);
    }
    if (settings.imageDefaults && typeof settings.imageDefaults === 'object') {
      applied.imageDefaults = await this.applyDefaultsSubpanel(
        'settings.imageDefaultsButton',
        settings.imageDefaults,
      );
    }
    if (settings.videoDefaults && typeof settings.videoDefaults === 'object') {
      applied.videoDefaults = await this.applyDefaultsSubpanel(
        'settings.videoDefaultsButton',
        settings.videoDefaults,
      );
    }
    const modelLabel = settings.modelLabel ?? settings.model;
    if (modelLabel !== undefined) {
      applied.modelLabel = await this.setModel(modelLabel);
    }
    if (settings.ratio !== undefined) {
      applied.ratio = await this.setRatio(settings.ratio);
    }
    if (settings.count !== undefined) {
      applied.count = await this.setCount(settings.count);
    }
    if (settings.duration !== undefined) {
      applied.duration = await this.setDuration(settings.duration);
    }
    if (settings.resolution !== undefined) {
      applied.resolution = await this.setResolution(settings.resolution);
    }
    if (settings.thinking !== undefined) {
      applied.thinking = await this.setThinking(settings.thinking);
    }

    if (
      applied.approval !== undefined
      || applied.instructions !== undefined
      || applied.imageDefaults !== undefined
      || applied.videoDefaults !== undefined
    ) {
      await this.close();
    }

    return applied;
  }

  /**
   * Read live Agent settings (approval, instructions, imageDefaults, videoDefaults) from the drawer.
   * @returns {Promise<object>}
   */
  async readLiveSettings() {
    await this.open();
    try {
      const result = {};

      const askRadio = await this.uiOptional('settings.approvalOption', {
        approval: 'ask',
        approvalLabel: 'Always',
      });
      const autoRadio = await this.uiOptional('settings.approvalOption', {
        approval: 'auto',
        approvalLabel: 'Never',
      });
      if (autoRadio && typeof autoRadio.isChecked === 'function' && await autoRadio.isChecked()) {
        result.approval = 'auto';
      } else if (askRadio && typeof askRadio.isChecked === 'function' && await askRadio.isChecked()) {
        result.approval = 'ask';
      }

      if (typeof this.page?.getByRole === 'function') {
        const expandBtn = this.page.getByRole('button', { name: 'Expand description' });
        let expandCount = await expandBtn.count();
        let expandRetries = 0;
        while (expandCount > 0) {
          await expandBtn.first().click();
          await this.page?.waitForTimeout?.(200);
          const nextCount = await expandBtn.count();
          if (nextCount >= expandCount) {
            expandRetries += 1;
            if (expandRetries >= 3) {
              break;
            }
          } else {
            expandRetries = 0;
          }
          expandCount = nextCount;
        }
      }

      const instructionInput = typeof this.page?.getByRole === 'function'
        ? this.page.getByRole('textbox', { name: 'Memory description' })
        : await this.uiOptional('settings.instructionInput', { index: 0 });
      if (instructionInput && typeof instructionInput.count === 'function') {
        const count = await instructionInput.count();
        const items = [];
        for (let i = 0; i < count; i += 1) {
          const val = await instructionInput.nth(i).inputValue();
          if (val && val.trim()) {
            items.push(val.trim());
          }
        }
        result.instructions = items;
      }

      const imgBtn = await this.uiOptional('settings.imageDefaultsButton');
      if (imgBtn && typeof imgBtn.textContent === 'function') {
        const parsedImg = parseDefaultsSummary(await imgBtn.textContent());
        if (parsedImg) {
          result.imageDefaults = parsedImg;
          if (typeof imgBtn.click === 'function') {
            await imgBtn.click();
            await this.page?.waitForTimeout?.(250);
            try {
              for (const level of VALID_THINKING_LEVELS) {
                const radio = await this.uiOptional('settings.thinkingOption', {
                  thinking: level,
                  thinkingLabel: THINKING_LEVEL_LABELS[level],
                });
                const checkedRadio = typeof this.page?.getByRole === 'function'
                  ? this.page.getByRole('radio', { name: THINKING_LEVEL_LABELS[level], exact: true })
                  : radio;
                const hasRadio = checkedRadio && typeof checkedRadio.count === 'function'
                  ? (await checkedRadio.count().catch(() => 0)) > 0
                  : Boolean(checkedRadio);
                if (hasRadio && typeof checkedRadio.isChecked === 'function' && await checkedRadio.isChecked().catch(() => false)) {
                  result.imageDefaults.thinkingLevel = level;
                  break;
                }
              }
              for (const res of VALID_IMAGE_RESOLUTIONS) {
                const resLabel = IMAGE_RESOLUTION_LABELS[res];
                const radio = await this.uiOptional('settings.resolutionOption', {
                  resolution: res,
                  resolutionLabel: resLabel,
                });
                const checkedRadio = typeof this.page?.getByRole === 'function'
                  ? this.page.getByRole('radio', { name: resLabel, exact: true })
                  : radio;
                const hasRadio = checkedRadio && typeof checkedRadio.count === 'function'
                  ? (await checkedRadio.count().catch(() => 0)) > 0
                  : Boolean(checkedRadio);
                if (hasRadio && typeof checkedRadio.isChecked === 'function' && await checkedRadio.isChecked().catch(() => false)) {
                  result.imageDefaults.resolution = res;
                  break;
                }
              }
            } finally {
              const backBtn = await this.uiOptional('settings.drawerClose');
              if (backBtn) {
                await backBtn.click();
                await this.page?.waitForTimeout?.(250);
              }
            }
          }
        }
      }

      const vidBtn = await this.uiOptional('settings.videoDefaultsButton');
      if (vidBtn && typeof vidBtn.textContent === 'function') {
        const parsedVid = parseDefaultsSummary(await vidBtn.textContent());
        if (parsedVid) {
          result.videoDefaults = parsedVid;
        }
      }

      return result;
    } finally {
      await this.close();
    }
  }

  /**
   * Read available models from NetworkSniffer (`yBhWQ` / `HTrJv`) along with active mode.
   * @returns {Promise<{ mode: string | null, models: unknown }>}
   */
  async getSettings() {
    const enabledModels = this.getLatestRpc('yBhWQ')?.payload ?? null;
    const catalog = this.getLatestRpc('HTrJv')?.payload ?? null;
    return {
      mode: this._activeMode,
      models: enabledModels ?? catalog ?? [],
    };
  }
}
