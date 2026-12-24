import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  SLIM_CHROME_FLAGS,
  ProfilePool,
  assertSafeUserDataDir,
  buildChromeArgs,
  ensureAuthenticated,
} from '../../src/browser/profile-pool.js';
import { FlowApiError } from '../../src/state/errors.js';

function createMockBrowser(initialUrl = 'https://flow.google.com/fx/tools/flow') {
  let closed = false;
  const page = {
    url: () => initialUrl,
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
  };
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    isConnected: () => !closed,
    close: async () => {
      closed = true;
    },
  };
  return { browser, context, page };
}

describe('browser-runtime profile-pool', () => {
  it('assembles SLIM_CHROME_FLAGS and isolated userDataDir in buildChromeArgs', () => {
    const targetDir = path.join('C:', 'Chrome', 'User Data-Flow');
    const args = buildChromeArgs({
      userDataDir: targetDir,
      cdpPort: 9225,
      headless: true,
    });

    assert.ok(args.includes('--remote-debugging-port=9225'));
    assert.ok(args.includes(`--user-data-dir=${path.resolve(targetDir)}`));
    assert.ok(args.includes('--headless=new'));

    for (const flag of SLIM_CHROME_FLAGS) {
      assert.ok(args.includes(flag), `Missing slim flag: ${flag}`);
    }
  });

  it('refuses default Chrome "User Data" directory with FlowApiError 400', async () => {
    const dangerousDirs = [
      'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data',
      '/home/alice/.config/google-chrome/User Data/',
      'User Data',
      '',
    ];

    for (const dir of dangerousDirs) {
      assert.throws(
        () => assertSafeUserDataDir(dir),
        (err) => err instanceof FlowApiError && err.statusCode === 400 && err.code === 'INVALID_PROFILE_DIR',
      );
    }

    const pool = new ProfilePool();
    assert.throws(
      () => pool.register('a@test.com', { userDataDir: 'C:\\Google\\Chrome\\User Data' }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );

    await assert.rejects(
      () => pool.attach('a@test.com', {
        userDataDir: 'C:\\Google\\Chrome\\User Data',
        fetchFn: async () => ({ ok: false }),
      }),
      (err) => err instanceof FlowApiError && err.statusCode === 400,
    );
  });

  it('ensureAuthenticated throws FlowApiError(AUTH_EXPIRED, 401) on accounts.google.com redirect', () => {
    assert.equal(ensureAuthenticated({ url: () => 'https://flow.google.com/fx/tools/flow' }), true);
    assert.equal(ensureAuthenticated({ url: () => 'about:blank' }), true);

    assert.throws(
      () => ensureAuthenticated({ url: () => 'https://accounts.google.com/v3/signin/identifier' }),
      (err) => err instanceof FlowApiError && err.code === 'AUTH_EXPIRED' && err.statusCode === 401,
    );
  });

  it('attaches to an already-running CDP endpoint without spawning Chrome', async () => {
    const connectCalls = [];
    const spawnCalls = [];
    const { browser } = createMockBrowser('https://flow.google.com/fx/tools/flow');

    const pool = new ProfilePool({
      chromium: {
        connectOverCDP: async (url) => {
          connectCalls.push(url);
          return browser;
        },
      },
      spawnFn: (...args) => {
        spawnCalls.push(args);
        return { unref: () => {}, kill: () => {} };
      },
      fetchFn: async (url) => {
        assert.equal(url, 'http://127.0.0.1:9223/json/version');
        return { ok: true };
      },
    });

    const entry = await pool.attach('user1@example.com', {
      cdpPort: 9223,
      userDataDir: 'C:\\Chrome\\User Data-Flow',
    });

    assert.deepEqual(connectCalls, ['http://127.0.0.1:9223']);
    assert.equal(spawnCalls.length, 0);
    assert.equal(entry.ownedProcess, false);
    assert.equal(entry.cdpPort, 9223);
  });

  it('spawns Chrome with SLIM_CHROME_FLAGS when CDP is not running and waits for /json/version', async () => {
    const spawnCalls = [];
    const connectCalls = [];
    let versionChecks = 0;
    let killed = false;
    const { browser } = createMockBrowser('https://flow.google.com/fx/tools/flow');

    const pool = new ProfilePool({
      chromium: {
        connectOverCDP: async (url) => {
          connectCalls.push(url);
          return browser;
        },
      },
      spawnFn: (exe, args, opts) => {
        spawnCalls.push({ exe, args, opts });
        return {
          unref: () => {},
          kill: () => {
            killed = true;
          },
        };
      },
      fetchFn: async () => {
        versionChecks += 1;
        return { ok: versionChecks >= 2 };
      },
      existsSync: (p) => p === 'C:\\Mock\\chrome.exe',
      mkdirSync: () => {},
    });

    const entry = await pool.attach('user2@example.com', {
      cdpPort: 9224,
      userDataDir: 'C:\\Chrome\\User Data-Flow-2',
      chromeExecutablePath: 'C:\\Mock\\chrome.exe',
      pollIntervalMs: 5,
      launchTimeoutMs: 500,
    });

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].exe, 'C:\\Mock\\chrome.exe');
    assert.ok(spawnCalls[0].args.includes('--remote-debugging-port=9224'));
    for (const flag of SLIM_CHROME_FLAGS) {
      assert.ok(spawnCalls[0].args.includes(flag));
    }
    assert.deepEqual(connectCalls, ['http://127.0.0.1:9224']);
    assert.equal(entry.ownedProcess, true);

    const detached = await pool.detach('user2@example.com', { closeBrowser: true });
    assert.equal(detached, true);
    assert.equal(killed, true);
  });

  it('supports multi-account register, attach, list, require, and detach', async () => {
    const connectedUrls = [];
    const pool = new ProfilePool({
      chromium: {
        connectOverCDP: async (url) => {
          connectedUrls.push(url);
          return createMockBrowser('https://flow.google.com/fx/tools/flow').browser;
        },
      },
      fetchFn: async () => ({ ok: true }),
    });

    pool.register('alice@example.com', {
      cdpPort: 9223,
      userDataDir: 'C:\\Chrome\\User Data-Flow-Alice',
    });
    pool.register('bob@example.com', {
      cdpPort: 9224,
      userDataDir: 'C:\\Chrome\\User Data-Flow-Bob',
    });

    await pool.attach('alice@example.com');
    await pool.attach('bob@example.com');

    assert.deepEqual(connectedUrls, [
      'http://127.0.0.1:9223',
      'http://127.0.0.1:9224',
    ]);

    const list = pool.list();
    assert.equal(list.length, 2);
    assert.equal(list.every((item) => item.connected === true), true);

    assert.equal(pool.get('alice@example.com').cdpPort, 9223);
    assert.equal(pool.require('bob@example.com').cdpPort, 9224);
    assert.throws(
      () => pool.require('missing@example.com'),
      (err) => err instanceof FlowApiError && err.code === 'ACCOUNT_NOT_FOUND' && err.statusCode === 404,
    );

    await pool.detachAll();
    assert.equal(pool.get('alice@example.com'), null);
    assert.equal(pool.get('bob@example.com'), null);
  });
});
