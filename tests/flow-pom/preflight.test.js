import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposerBar } from '../../src/pom/ComposerBar.js';
import { AgentSettingsDrawer } from '../../src/pom/AgentSettingsDrawer.js';
import { AssetPickerModal } from '../../src/pom/AssetPickerModal.js';
import { NetworkSniffer } from '../../src/browser/network-sniffer.js';
import { FlowApiError } from '../../src/state/errors.js';

function createMockLocator({
  attrs = {},
  value = '',
  visible = true,
  onClick = null,
  onFill = null,
  onSetInputFiles = null,
} = {}) {
  let currentValue = value;
  const locator = {
    clicks: 0,
    fills: [],
    uploadedFiles: [],
    async getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    async isVisible() {
      return visible;
    },
    async click() {
      locator.clicks += 1;
      if (onClick) {
        await onClick();
      }
    },
    async fill(nextValue) {
      currentValue = nextValue;
      locator.fills.push(nextValue);
      if (onFill) {
        await onFill(nextValue);
      }
    },
    async inputValue() {
      return currentValue;
    },
    async setInputFiles(filePath) {
      locator.uploadedFiles.push(filePath);
      if (onSetInputFiles) {
        await onSetInputFiles(filePath);
      }
    },
  };
  return locator;
}

function createMockContext(controlMap = {}) {
  const page = {
    on() {},
    url() {
      return 'https://flow.google.com/project/proj_123';
    },
  };

  const smartLocator = {
    async resolve(_page, key, vars = {}) {
      const entry = controlMap[key];
      if (!entry) {
        throw new FlowApiError('NOT_FOUND', `Missing mock control: ${key}`, 404);
      }
      if (typeof entry === 'function') {
        return entry(vars);
      }
      return entry;
    },
  };

  const sniffer = new NetworkSniffer();
  return { page, smartLocator, sniffer };
}

test('ComposerBar.submitPrompt throws PREFLIGHT_MISMATCH (409) with 0 clicks on mode mismatch', async () => {
  const submitButton = createMockLocator();
  const promptInput = createMockLocator();

  const ctx = createMockContext({
    'settings.modeOption': ({ mode }) => createMockLocator({
      attrs: { 'aria-selected': mode === 'Image' ? 'true' : 'false' },
    }),
    'composer.promptInput': promptInput,
    'composer.submitButton': submitButton,
  });

  const composer = new ComposerBar(ctx);

  await assert.rejects(
    () => composer.submitPrompt('A cinematic drone shot', { mode: 'Video' }),
    (err) => {
      assert.ok(err instanceof FlowApiError);
      assert.equal(err.code, 'PREFLIGHT_MISMATCH');
      assert.equal(err.statusCode, 409);
      return true;
    },
  );

  assert.equal(submitButton.clicks, 0);
  assert.equal(promptInput.fills.length, 0);
});

test('ComposerBar.submitPrompt throws PREFLIGHT_MISMATCH (409) with 0 clicks on model mismatch', async () => {
  const submitButton = createMockLocator();
  const promptInput = createMockLocator();

  const ctx = createMockContext({
    'settings.modeOption': ({ mode }) => createMockLocator({
      attrs: { 'aria-selected': mode === 'Image' ? 'true' : 'false' },
    }),
    'settings.modelOption': ({ modelLabel }) => createMockLocator({
      attrs: { 'aria-selected': modelLabel === 'Nano Banana 2' ? 'true' : 'false' },
    }),
    'composer.promptInput': promptInput,
    'composer.submitButton': submitButton,
  });

  const composer = new ComposerBar(ctx);

  await assert.rejects(
    () => composer.submitPrompt('Studio portrait', {
      mode: 'Image',
      modelLabel: 'Nano Banana Pro',
    }),
    (err) => {
      assert.ok(err instanceof FlowApiError);
      assert.equal(err.code, 'PREFLIGHT_MISMATCH');
      assert.equal(err.statusCode, 409);
      return true;
    },
  );

  assert.equal(submitButton.clicks, 0);
  assert.equal(promptInput.fills.length, 0);
});

test('ComposerBar.submitPrompt throws PREFLIGHT_MISMATCH (409) with 0 clicks on ratio mismatch', async () => {
  const submitButton = createMockLocator();
  const promptInput = createMockLocator();

  const ctx = createMockContext({
    'settings.modeOption': ({ mode }) => createMockLocator({
      attrs: { 'aria-selected': mode === 'Image' ? 'true' : 'false' },
    }),
    'settings.modelOption': () => createMockLocator({
      attrs: { 'aria-selected': 'true' },
    }),
    'settings.ratioOption': ({ ratio }) => createMockLocator({
      attrs: { 'aria-selected': ratio === '1:1' ? 'true' : 'false' },
    }),
    'composer.promptInput': promptInput,
    'composer.submitButton': submitButton,
  });

  const composer = new ComposerBar(ctx);

  await assert.rejects(
    () => composer.submitPrompt('Wide landscape', {
      mode: 'Image',
      modelLabel: 'Nano Banana 2',
      ratio: '16:9',
    }),
    (err) => {
      assert.ok(err instanceof FlowApiError);
      assert.equal(err.code, 'PREFLIGHT_MISMATCH');
      assert.equal(err.statusCode, 409);
      return true;
    },
  );

  assert.equal(submitButton.clicks, 0);
});

test('ComposerBar.submitPrompt fills prompt and clicks submit once when pre-flight matches', async () => {
  const submitButton = createMockLocator();
  const promptInput = createMockLocator();

  const ctx = createMockContext({
    'settings.modeOption': ({ mode }) => createMockLocator({
      attrs: { 'aria-selected': mode === 'Image' ? 'true' : 'false' },
    }),
    'settings.modelOption': ({ modelLabel }) => createMockLocator({
      attrs: { 'aria-selected': modelLabel === 'Nano Banana 2' ? 'true' : 'false' },
    }),
    'composer.promptInput': promptInput,
    'composer.submitButton': submitButton,
  });

  const composer = new ComposerBar(ctx);
  const result = await composer.submitPrompt('Cyberpunk alley in rain', {
    mode: 'Image',
    modelLabel: 'Nano Banana 2',
  });

  assert.equal(result.submitted, true);
  assert.equal(result.mode, 'Image');
  assert.equal(result.model, 'Nano Banana 2');
  assert.deepEqual(promptInput.fills, ['Cyberpunk alley in rain']);
  assert.equal(submitButton.clicks, 1);
});

test('ComposerBar.addMention formats character, voice, and asset mentions', async () => {
  const promptInput = createMockLocator();
  const ctx = createMockContext({
    'composer.promptInput': promptInput,
  });

  const composer = new ComposerBar(ctx);
  await composer.attachCharacter('hero_01');
  await composer.attachVoice('narrator');
  await composer.attachAsset('ref_abc123');

  const prompt = await composer.getPrompt();
  assert.equal(prompt, '@character_hero_01 @voice_narrator @ref_abc123');
});

test('AgentSettingsDrawer enforces instructions <= 3 and valid approval mode', async () => {
  const ctx = createMockContext({
    'settings.drawer': createMockLocator({ visible: true }),
    'settings.instructionInput': () => createMockLocator(),
    'settings.approvalOption': () => createMockLocator(),
  });

  const drawer = new AgentSettingsDrawer(ctx);

  await assert.rejects(
    () => drawer.setInstructions(['one', 'two', 'three', 'four']),
    (err) => {
      assert.ok(err instanceof FlowApiError);
      assert.equal(err.code, 'LIMIT_EXCEEDED');
      assert.equal(err.statusCode, 400);
      return true;
    },
  );

  await assert.rejects(
    () => drawer.setApproval('never'),
    (err) => {
      assert.ok(err instanceof FlowApiError);
      assert.equal(err.code, 'BAD_REQUEST');
      assert.equal(err.statusCode, 400);
      return true;
    },
  );

  const saved = await drawer.setInstructions(['keep lighting warm', '35mm lens']);
  assert.deepEqual(saved, ['keep lighting warm', '35mm lens']);

  const approval = await drawer.setApproval('auto');
  assert.equal(approval, 'auto');
});

test('AssetPickerModal.uploadFile uploads via setInputFiles and resolves referenceId from NetworkSniffer', async () => {
  let snifferRef = null;
  const fileInput = createMockLocator({
    onSetInputFiles: async () => {
      setTimeout(async () => {
        const innerPayload = JSON.stringify({
          referenceId: 'ref_media_9876543210',
          url: 'https://lh3.googleusercontent.com/asb/sample-asset',
        });
        const frame = JSON.stringify([['wrb.fr', 'as29s', innerPayload]]);
        await snifferRef.handleResponse({
          url: () => 'https://flow.google.com/_/FlowUi/data/batchexecute',
          text: async () => `)]}'\n${frame}`,
        });
      }, 10);
    },
  });

  const ctx = createMockContext({
    'assetPicker.fileInput': fileInput,
  });
  snifferRef = ctx.sniffer;

  const modal = new AssetPickerModal(ctx);
  const uploaded = await modal.uploadFile('fixtures/sample.png', { timeoutMs: 1000 });

  assert.deepEqual(fileInput.uploadedFiles, ['fixtures/sample.png']);
  assert.equal(uploaded.referenceId, 'ref_media_9876543210');
  assert.equal(uploaded.mediaGenerationId, 'ref_media_9876543210');
  assert.equal(uploaded.url, 'https://lh3.googleusercontent.com/asb/sample-asset');
});
