import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb } from '../../src/state/db.js';
import { loadConfig, PACKAGE_ROOT } from '../../src/config.js';

describe('core-state db', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn();
    }
  });

  it('creates all 6 tables idempotently and seeds default account', () => {
    const store = initDb(':memory:', {
      config: {
        expectedAccount: 'default@example.com',
        chromeUserDataDir: 'C:/Chrome/User Data-Flow',
        cdpPort: 9223,
      },
    });
    cleanups.push(() => store.close());

    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

    assert.deepEqual(tables, ['accounts', 'assets', 'chats', 'heals', 'jobs', 'sse_events']);

    const seeded = store.accounts.get('default@example.com');
    assert.ok(seeded);
    assert.equal(seeded.is_default, 1);
    assert.equal(seeded.cdp_port, 9223);
  });

  it('updates default account when expectedAccount changes in config', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-db-reseed-'));
    const dbFile = path.join(tmpDir, 'flow.sqlite');

    const store1 = initDb(dbFile, {
      config: {
        expectedAccount: 'old@example.com',
        chromeUserDataDir: 'C:/Chrome/User Data-Flow',
        cdpPort: 9223,
      },
    });
    assert.equal(store1.accounts.getDefault().email, 'old@example.com');
    store1.close();

    const store2 = initDb(dbFile, {
      config: {
        expectedAccount: 'new@example.com',
        chromeUserDataDir: 'C:/Chrome/User Data-Flow',
        cdpPort: 9223,
      },
    });
    cleanups.push(() => {
      store2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    assert.equal(store2.accounts.getDefault().email, 'new@example.com');
    assert.equal(store2.accounts.get('new@example.com').is_default, 1);
    assert.equal(store2.accounts.get('old@example.com'), null);
  });

  it('enables WAL mode on file-backed SQLite database', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-db-test-'));
    const dbFile = path.join(tmpDir, 'flow.sqlite');
    const store = initDb(dbFile, { config: false });
    cleanups.push(() => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const mode = store.db.prepare('PRAGMA journal_mode;').get();
    assert.equal(mode.journal_mode.toLowerCase(), 'wal');
  });

  it('supports CRUD across accounts, jobs, assets, chats, sse_events, and heals', () => {
    const store = initDb(':memory:', { config: false });
    cleanups.push(() => store.close());

    // Accounts
    store.accounts.upsert({ email: 'a@test.com', credits: 100, tier: 'pro', is_default: 1 });
    store.accounts.upsert({ email: 'b@test.com', credits: 50, tier: 'free', is_default: 1 });
    assert.equal(store.accounts.get('a@test.com').is_default, 0);
    assert.equal(store.accounts.get('b@test.com').is_default, 1);

    // Jobs
    const job = store.jobs.create({
      jobid: 'job-1',
      email: 'a@test.com',
      endpoint: '/v1/google-flow/images',
      status: 'created',
      request: { prompt: 'sunset' },
    });
    assert.equal(job.status, 'created');
    store.jobs.update('job-1', { status: 'completed', response: { mediaId: 'm-1' } });
    assert.equal(store.jobs.get('job-1').status, 'completed');
    assert.equal(store.jobs.stats().total, 1);

    // Assets
    store.assets.upsert({ media_id: 'm-1', email: 'a@test.com', project_id: 'p-1', media_type: 'image' });
    store.assets.upsert({ media_id: 'm-2', email: 'a@test.com', project_id: 'p-1', media_type: 'video', is_upload: 1 });
    assert.equal(store.assets.list({ projectId: 'p-1' }).length, 2);
    assert.equal(store.assets.deleteMany(['m-1', 'm-2']), 2);

    // Chats & SSE events
    store.chats.upsert({ chat_id: 'chat-1', email: 'a@test.com', title: 'Test Chat' });
    const e1 = store.sseEvents.append('chat-1', 'turn_start', { turn: 1 });
    const e2 = store.sseEvents.append('chat-1', 'turn_end', { turn: 1 });
    assert.ok(e2.id > e1.id);
    const replay = store.sseEvents.listAfter('chat-1', e1.id);
    assert.equal(replay.length, 1);
    assert.equal(replay[0].event_type, 'turn_end');
    assert.equal(store.chats.delete('chat-1'), true);
    assert.equal(store.sseEvents.listAfter('chat-1', 0).length, 0);

    // Heals
    store.heals.create({
      heal_id: 'heal-1',
      jobid: 'job-1',
      control_key: 'composer.submit',
      aria_snapshot: '- button "Submit"',
    });
    assert.equal(store.heals.listPending().length, 1);
    store.heals.update('heal-1', { status: 'resolved', candidate: { role: 'button', name: 'Submit' } });
    assert.equal(store.heals.listPending().length, 0);
  });

  it('resolves loadConfig() and initDb() paths inside PACKAGE_ROOT even when process.cwd() is os.tmpdir()', () => {
    const origCwd = process.cwd();
    const relTestDb = path.join('data', `test-cwd-${Date.now()}.sqlite`);
    const expectedDbFile = path.resolve(PACKAGE_ROOT, relTestDb);
    cleanups.push(() => {
      process.chdir(origCwd);
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${expectedDbFile}${suffix}`, { force: true });
      }
    });

    process.chdir(os.tmpdir());

    const cfg = loadConfig();
    assert.equal(path.resolve(cfg.flowHome), PACKAGE_ROOT);
    assert.equal(path.isAbsolute(cfg.dbPath), true);
    assert.equal(cfg.dbPath.startsWith(PACKAGE_ROOT), true);
    assert.equal(cfg.mediaDir.startsWith(PACKAGE_ROOT), true);
    assert.equal(cfg.screenshotsDir.startsWith(PACKAGE_ROOT), true);
    assert.equal(cfg.selectorsRegistryPath.startsWith(PACKAGE_ROOT), true);
    assert.equal(path.isAbsolute(cfg.chromeUserDataDir), true);
    assert.equal(fs.existsSync(cfg.selectorsRegistryPath), true);

    const store = initDb(relTestDb, { config: false });
    cleanups.push(() => store.close());

    const dbList = store.db.prepare('PRAGMA database_list;').get();
    assert.equal(path.resolve(dbList.file), expectedDbFile);
  });

  it('expands ~ paths and defaults chromeUserDataDir inside flowHome in loadConfig()', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-cfg-tilde-'));
    const cfgTilde = path.join(tmpDir, 'flow.tilde.json');
    const cfgDefault = path.join(tmpDir, 'flow.default.json');
    fs.writeFileSync(cfgTilde, JSON.stringify({
      chromeUserDataDir: '~/flow-chrome-profile',
    }), 'utf8');
    fs.writeFileSync(cfgDefault, JSON.stringify({}), 'utf8');
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const tildeParsed = loadConfig(cfgTilde);
    assert.equal(tildeParsed.chromeUserDataDir, path.join(os.homedir(), 'flow-chrome-profile'));

    const defaultParsed = loadConfig(cfgDefault, { defaultFlowHome: tmpDir });
    assert.equal(defaultParsed.chromeUserDataDir, path.join(tmpDir, 'data', 'chrome-profile'));
  });
});
