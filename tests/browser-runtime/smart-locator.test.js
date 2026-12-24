import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SmartLocator } from '../../src/browser/healer/smart-locator.js';
import { PACKAGE_ROOT } from '../../src/config.js';
import { AgentHealer } from '../../src/browser/healer/agent-healer.js';
import { FlowApiError } from '../../src/state/errors.js';
import { initDb } from '../../src/state/db.js';
import { JobQueue } from '../../src/state/job-queue.js';

function createMockLocator(matches, tag = 'mock') {
  return {
    tag,
    async count() {
      return matches ? 1 : 0;
    },
    first() {
      return this;
    },
    async isVisible() {
      return Boolean(matches);
    },
    async ariaSnapshot() {
      return '- document:\n  - button "Healed Create"\n  - textbox "Prompt"';
    },
  };
}

function createMockPage({
  roles = {},
  labels = {},
  css = {},
  texts = {},
  ariaSnapshotText = '- document:\n  - button "Healed Create"',
} = {}) {
  return {
    getByRole(role, options = {}) {
      const key = options.name ? `${role}:${options.name}` : role;
      return createMockLocator(Boolean(roles[key]), `role:${key}`);
    },
    getByLabel(label) {
      return createMockLocator(Boolean(labels[label]), `aria:${label}`);
    },
    locator(selector) {
      if (selector === 'body') {
        return {
          async count() {
            return 1;
          },
          first() {
            return this;
          },
          async isVisible() {
            return true;
          },
          async ariaSnapshot() {
            return ariaSnapshotText;
          },
        };
      }
      return createMockLocator(Boolean(css[selector]), `css:${selector}`);
    },
    getByText(text) {
      return createMockLocator(Boolean(texts[text]), `text:${text}`);
    },
    async screenshot({ path: outPath }) {
      fs.writeFileSync(outPath, Buffer.from('fake-png-bytes'));
    },
  };
}

describe('SmartLocator & AgentHealer', () => {
  let tmpDir;
  let registryPath;
  let screenshotsDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-healer-test-'));
    registryPath = path.join(tmpDir, 'selectors.registry.json');
    screenshotsDir = path.join(tmpDir, 'screenshots');

    const baseRegistry = JSON.parse(
      fs.readFileSync(path.resolve(PACKAGE_ROOT, 'config', 'selectors.registry.json'), 'utf8'),
    );
    fs.writeFileSync(registryPath, `${JSON.stringify(baseRegistry, null, 2)}\n`, 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves tiered strategies in order (role -> aria -> css -> text) with vars', async () => {
    const smartLocator = new SmartLocator({ registryPath });

    // Only CSS strategy matches for composer.submitButton
    const page1 = createMockPage({
      css: { 'button[data-testid="submit-prompt"]': true },
    });
    const loc1 = await smartLocator.resolve(page1, 'composer.submitButton');
    assert.equal(loc1.tag, 'css:button[data-testid="submit-prompt"]');

    // Only text strategy with template interpolation matches for settings.modelOption
    const page2 = createMockPage({
      texts: { 'Veo 3.1 - Fast': true },
    });
    const loc2 = await smartLocator.resolve(page2, 'settings.modelOption', {
      modelLabel: 'Veo 3.1 - Fast',
    });
    assert.equal(loc2.tag, 'text:Veo 3.1 - Fast');
  });

  it('rejects resolution when mustNotOpen or verifyOpen gates fail', async () => {
    const smartLocator = new SmartLocator({ registryPath });

    // mustNotOpen matches: Sign in dialog is open
    const blockedPage = createMockPage({
      roles: {
        'textbox:Describe what you want to create': true,
        'dialog:Sign in': true,
      },
    });

    await assert.rejects(
      () => smartLocator.resolve(blockedPage, 'composer.promptInput'),
      (err) => err instanceof FlowApiError && err.statusCode === 428 && err.code === 'HEALING_REQUIRED',
    );

    // verifyOpen fails: settings-drawer is not visible
    const missingDrawerPage = createMockPage({
      roles: { 'button:Settings': true },
      css: {},
    });

    await assert.rejects(
      () => smartLocator.resolve(missingDrawerPage, 'settings.drawerToggle'),
      (err) => err instanceof FlowApiError && err.statusCode === 428,
    );

    // verifyOpen passes when settings-drawer is visible
    const openDrawerPage = createMockPage({
      roles: { 'button:Settings': true },
      css: { '[data-testid="settings-drawer"]': true },
    });
    const resolved = await smartLocator.resolve(openDrawerPage, 'settings.drawerToggle');
    assert.equal(resolved.tag, 'role:button:Settings');
  });

  it('heals via MCP sampling/createMessage, dry-runs candidates, and prepends winner to registry', async () => {
    let samplingCalled = false;
    const healer = new AgentHealer({
      screenshotsDir,
      samplingCallback: async (req) => {
        samplingCalled = true;
        assert.equal(req.method, 'sampling/createMessage');
        assert.ok(req.healPayload.ariaSnapshot.includes('Healed Create'));
        assert.ok(fs.existsSync(req.healPayload.screenshotPath));

        return {
          content: {
            type: 'text',
            text: JSON.stringify({
              strategies: [
                { type: 'css', selector: 'button.nonexistent' },
                { type: 'css', selector: 'button[data-healed="create-v2"]' },
              ],
            }),
          },
        };
      },
    });

    const smartLocator = new SmartLocator({ registryPath, healer });
    const page = createMockPage({
      css: { 'button[data-healed="create-v2"]': true },
    });

    const locator = await smartLocator.resolve(page, 'composer.submitButton');
    assert.equal(samplingCalled, true);
    assert.equal(locator.tag, 'css:button[data-healed="create-v2"]');

    // Verify winner was prepended and persisted to selectors.registry.json
    const updated = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    assert.deepEqual(updated.controls['composer.submitButton'].strategies[0], {
      type: 'css',
      selector: 'button[data-healed="create-v2"]',
    });
  });

  it('enforces max 3 dry-run attempts before failing with 428', async () => {
    const healer = new AgentHealer({
      screenshotsDir,
      maxDryRunAttempts: 3,
      samplingCallback: async () => ({
        strategies: [
          { type: 'css', selector: '.miss-1' },
          { type: 'css', selector: '.miss-2' },
          { type: 'css', selector: '.miss-3' },
          { type: 'css', selector: '.would-hit-4' },
        ],
      }),
    });

    const smartLocator = new SmartLocator({ registryPath, healer });
    const page = createMockPage({
      css: { '.would-hit-4': true },
    });

    await assert.rejects(
      () => smartLocator.resolve(page, 'composer.submitButton'),
      (err) => err instanceof FlowApiError && err.statusCode === 428 && err.code === 'HEALING_REQUIRED',
    );
  });

  it('throws FlowApiError(428) with diagnostic payload when no sampling or jobQueue is present', async () => {
    const healer = new AgentHealer({ screenshotsDir });
    const smartLocator = new SmartLocator({ registryPath, healer });
    const page = createMockPage({
      ariaSnapshotText: '- document:\n  - button "Different Label"',
    });

    await assert.rejects(
      () => smartLocator.resolve(page, 'composer.submitButton'),
      (err) => {
        assert.ok(err instanceof FlowApiError);
        assert.equal(err.code, 'HEALING_REQUIRED');
        assert.equal(err.statusCode, 428);
        assert.ok(err.details.healId);
        assert.equal(err.details.controlKey, 'composer.submitButton');
        assert.ok(err.details.description);
        assert.ok(err.details.verifyRule);
        assert.ok(err.details.ariaSnapshot.includes('Different Label'));
        assert.ok(fs.existsSync(err.details.screenshotPath));
        return true;
      },
    );
  });

  it('pauses active JobQueue job in healing_required state and resumes cleanly via resolveHeal', async () => {
    const repos = initDb(':memory:');
    try {
      repos.accounts.upsert({ email: 'healer-test@example.com' });
      const jobQueue = new JobQueue(repos);
      const healer = new AgentHealer({ screenshotsDir, jobQueue });
      const smartLocator = new SmartLocator({ registryPath, healer });

      const page = createMockPage({
        css: { 'button[data-testid="new-create-btn"]': true },
      });

      const { jobid } = jobQueue.enqueue(
        'healer-test@example.com',
        { endpoint: 'images.generate' },
        async ({ jobid: activeJobId }) => {
          const btn = await smartLocator.resolve(page, 'composer.submitButton', {}, { jobid: activeJobId });
          return { clickedTag: btn.tag };
        },
      );

      // Wait until job enters healing_required
      let pending = [];
      for (let i = 0; i < 40; i += 1) {
        pending = healer.listPendingHeals();
        if (pending.length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      assert.equal(pending.length, 1);
      assert.equal(repos.jobs.get(jobid).status, 'healing_required');
      assert.ok(pending[0].aria_snapshot.includes('Healed Create'));
      assert.ok(fs.existsSync(pending[0].screenshot_path));

      // Resume heal with valid candidate
      healer.resolveHeal(pending[0].heal_id, [
        { type: 'css', selector: 'button[data-testid="new-create-btn"]' },
      ]);

      await jobQueue.waitForIdle('healer-test@example.com');

      const completed = repos.jobs.get(jobid);
      assert.equal(completed.status, 'completed');
      assert.deepEqual(JSON.parse(completed.response_json), {
        clickedTag: 'css:button[data-testid="new-create-btn"]',
      });

      const updatedRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      assert.deepEqual(updatedRegistry.controls['composer.submitButton'].strategies[0], {
        type: 'css',
        selector: 'button[data-testid="new-create-btn"]',
      });
    } finally {
      repos.close();
    }
  });
});
