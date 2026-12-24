import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSetup } from '../../scripts/setup.js';

describe('scripts/setup', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()();
    }
  });

  it('creates portable config and isolated directories without overwriting existing config', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-setup-test-'));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    fs.mkdirSync(path.join(tmpRoot, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'config', 'flow.config.example.json'),
      JSON.stringify({
        expectedAccount: 'you@example.com',
        chromeUserDataDir: 'data/chrome-profile',
        cdpPort: 9223,
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'config', 'selectors.registry.json'),
      '{}\n',
      'utf8',
    );

    const first = runSetup(['--email', 'alice@example.com'], { packageRoot: tmpRoot });
    assert.equal(first.createdConfig, true);
    assert.equal(first.config.expectedAccount, 'alice@example.com');
    assert.equal(first.safeProfileDir, path.resolve(tmpRoot, 'data', 'chrome-profile'));
    assert.equal(fs.existsSync(first.safeProfileDir), true);
    assert.equal(fs.existsSync(first.config.mediaDir), true);
    assert.equal(fs.existsSync(first.config.screenshotsDir), true);

    const second = runSetup([], { packageRoot: tmpRoot });
    assert.equal(second.createdConfig, false);
    assert.equal(second.existed, true);
    assert.equal(second.config.expectedAccount, 'alice@example.com');
  });
});
