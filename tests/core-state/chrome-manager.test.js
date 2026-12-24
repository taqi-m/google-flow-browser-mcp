import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FLAG_CATALOG,
  applyFlagPreset,
  cleanProfileCache,
  createProjectProfile,
  deleteProjectProfile,
  formatChromeCommand,
  listProjectProfiles,
  probeCdpStatus,
  sanitizeProfileName,
  setActiveProfile,
  toggleFlag,
} from '../../scripts/chrome-manager.js';

function makeTempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-chrome-mgr-'));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'config', 'flow.config.example.json'),
    JSON.stringify({
      flowUrl: 'https://flow.google.com',
      expectedAccount: 'you@example.com',
      chromeUserDataDir: 'data/chrome-profile',
      cdpPort: 9223,
      headless: false,
      slimChromeFlags: ['--disable-sync', '--disable-extensions'],
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(root, 'config', 'selectors.registry.json'), '{}\n', 'utf8');
  return root;
}

describe('scripts/chrome-manager', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()();
    }
  });

  it('creates, lists, switches, cleans cache, and deletes project profile subfolders', () => {
    const root = makeTempProject();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const created = createProjectProfile('Work Account!', {
      rootDir: root,
      activate: true,
      email: 'work@example.com',
    });
    assert.equal(created.name, 'work-account');
    assert.equal(created.relativePath, 'data/profiles/work-account');
    assert.equal(fs.existsSync(created.path), true);

    const cacheDir = path.join(created.path, 'Default', 'Cache');
    const cookiesFile = path.join(created.path, 'Default', 'Cookies');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'blob.bin'), 'cache-data');
    fs.writeFileSync(cookiesFile, 'auth-cookie');

    const profiles = listProjectProfiles(root);
    const workEntry = profiles.find((p) => p.name === 'work-account');
    assert.ok(workEntry);
    assert.equal(workEntry.active, true);
    assert.equal(workEntry.initialized, true);

    const cleaned = cleanProfileCache(created.path);
    assert.equal(cleaned.removedPaths, 1);
    assert.equal(fs.existsSync(cacheDir), false);
    assert.equal(fs.existsSync(cookiesFile), true);

    // Cannot delete active profile
    assert.throws(() => deleteProjectProfile(created.path, { rootDir: root }));

    // Switch back to default then delete work-account
    setActiveProfile('data/chrome-profile', { rootDir: root });
    const deleted = deleteProjectProfile(created.path, { rootDir: root });
    assert.equal(deleted.deleted, true);
    assert.equal(fs.existsSync(created.path), false);
  });

  it('rejects unsafe profile names like "User Data"', () => {
    assert.throws(() => sanitizeProfileName('User Data'));
    assert.throws(() => sanitizeProfileName('..'));
    assert.throws(() => sanitizeProfileName('   '));
  });

  it('toggles flags, applies presets, and formats command preview', () => {
    const root = makeTempProject();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    assert.ok(FLAG_CATALOG.length >= 8);
    for (const item of FLAG_CATALOG) {
      assert.ok(item.flag.startsWith('--'));
      assert.ok(item.description.length > 10);
    }

    const res1 = toggleFlag('--mute-audio', { rootDir: root });
    assert.equal(res1.enabled, true);
    assert.ok(res1.flags.includes('--mute-audio'));

    const res2 = toggleFlag('--mute-audio', { rootDir: root });
    assert.equal(res2.enabled, false);
    assert.equal(res2.flags.includes('--mute-audio'), false);

    const preset = applyFlagPreset('quiet', { rootDir: root });
    assert.ok(preset.flags.includes('--mute-audio'));
    assert.ok(preset.flags.includes('--window-size=1280,800'));

    const cmd = formatChromeCommand(root);
    assert.ok(cmd.includes('--remote-debugging-port=9223'));
    assert.ok(cmd.includes('--mute-audio'));
  });

  it('probes CDP status and detects Google login vs ready Flow tabs', async () => {
    const loginStatus = await probeCdpStatus(9223, async (url) => {
      if (url.endsWith('/json/version')) {
        return { ok: true, json: async () => ({ Browser: 'Chrome/135.0' }) };
      }
      return {
        ok: true,
        json: async () => ([
          { type: 'page', title: 'Sign in', url: 'https://accounts.google.com/v3/signin' },
        ]),
      };
    });
    assert.equal(loginStatus.online, true);
    assert.equal(loginStatus.needsLogin, true);
    assert.equal(loginStatus.flowOpen, false);

    const offlineStatus = await probeCdpStatus(9223, async () => {
      throw new Error('ECONNREFUSED');
    });
    assert.equal(offlineStatus.online, false);
  });
});
