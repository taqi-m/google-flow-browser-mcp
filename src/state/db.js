import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, PACKAGE_ROOT } from '../config.js';

const DEFAULT_DB_PATH = path.resolve(PACKAGE_ROOT, 'data', 'flow.sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  email TEXT PRIMARY KEY,
  user_data_dir TEXT,
  cdp_port INTEGER,
  tier TEXT,
  credits INTEGER,
  status TEXT DEFAULT 'unknown',
  is_default INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  jobid TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT,
  response_json TEXT,
  error_json TEXT,
  reply_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_email_status ON jobs (email, status);

CREATE TABLE IF NOT EXISTS assets (
  media_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  project_id TEXT,
  media_type TEXT,
  is_upload INTEGER DEFAULT 0,
  local_path TEXT,
  remote_url TEXT,
  url_expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_email_project ON assets (email, project_id);

CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  project_id TEXT,
  title TEXT,
  status TEXT DEFAULT 'idle',
  approval_mode TEXT DEFAULT 'ask',
  pending_approval_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sse_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sse_events_chat_id ON sse_events (chat_id, id);

CREATE TABLE IF NOT EXISTS heals (
  heal_id TEXT PRIMARY KEY,
  jobid TEXT NOT NULL,
  control_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  aria_snapshot TEXT,
  screenshot_path TEXT,
  candidate_json TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_heals_jobid_status ON heals (jobid, status);
`;

function nowIso() {
  return new Date().toISOString();
}

function toJsonString(value) {
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Build typed repository helpers around an open DatabaseSync instance.
 */
export function createRepositories(db) {
  const accounts = {
    list() {
      return db.prepare('SELECT * FROM accounts ORDER BY is_default DESC, email ASC').all();
    },

    get(email) {
      return db.prepare('SELECT * FROM accounts WHERE email = ?').get(email) ?? null;
    },

    getDefault() {
      return (
        db.prepare('SELECT * FROM accounts WHERE is_default = 1 LIMIT 1').get() ??
        db.prepare('SELECT * FROM accounts ORDER BY email ASC LIMIT 1').get() ??
        null
      );
    },

    count() {
      return db.prepare('SELECT COUNT(*) AS count FROM accounts').get().count;
    },

    upsert(account) {
      const updatedAt = account.updated_at ?? nowIso();
      const isDefault = account.is_default ? 1 : 0;
      const upsertRow = () => {
        if (isDefault === 1) {
          db.prepare('UPDATE accounts SET is_default = 0 WHERE email != ?').run(account.email);
        }
        db.prepare(`
          INSERT INTO accounts (email, user_data_dir, cdp_port, tier, credits, status, is_default, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(email) DO UPDATE SET
            user_data_dir = COALESCE(excluded.user_data_dir, accounts.user_data_dir),
            cdp_port = COALESCE(excluded.cdp_port, accounts.cdp_port),
            tier = COALESCE(excluded.tier, accounts.tier),
            credits = COALESCE(excluded.credits, accounts.credits),
            status = COALESCE(excluded.status, accounts.status),
            is_default = excluded.is_default,
            updated_at = excluded.updated_at
        `).run(
          account.email,
          account.user_data_dir ?? null,
          account.cdp_port ?? null,
          account.tier ?? null,
          account.credits ?? null,
          account.status ?? 'unknown',
          isDefault,
          updatedAt,
        );
      };

      if (isDefault === 1) {
        runInTransaction(db, upsertRow);
      } else {
        upsertRow();
      }
      return this.get(account.email);
    },

    update(email, patch) {
      const existing = this.get(email);
      if (!existing) {
        return null;
      }
      return this.upsert({
        ...existing,
        ...patch,
        email,
        updated_at: nowIso(),
      });
    },

    delete(email) {
      const info = db.prepare('DELETE FROM accounts WHERE email = ?').run(email);
      return info.changes > 0;
    },
  };

  const jobs = {
    create(job) {
      const createdAt = job.created_at ?? nowIso();
      const updatedAt = job.updated_at ?? createdAt;
      db.prepare(`
        INSERT INTO jobs (jobid, email, endpoint, status, request_json, response_json, error_json, reply_url, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        job.jobid,
        job.email,
        job.endpoint,
        job.status ?? 'created',
        toJsonString(job.request_json ?? job.request),
        toJsonString(job.response_json ?? job.response),
        toJsonString(job.error_json ?? job.error),
        job.reply_url ?? job.replyUrl ?? null,
        createdAt,
        updatedAt,
      );
      return this.get(job.jobid);
    },

    get(jobid) {
      return db.prepare('SELECT * FROM jobs WHERE jobid = ?').get(jobid) ?? null;
    },

    list(filters = {}) {
      const clauses = [];
      const params = [];
      if (filters.email) {
        clauses.push('email = ?');
        params.push(filters.email);
      }
      if (filters.status) {
        clauses.push('status = ?');
        params.push(filters.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Number.isInteger(filters.limit) && filters.limit > 0
        ? `LIMIT ${filters.limit}`
        : '';
      return db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC ${limit}`).all(...params);
    },

    update(jobid, patch) {
      const existing = this.get(jobid);
      if (!existing) {
        return null;
      }
      const updatedAt = patch.updated_at ?? nowIso();
      const status = patch.status ?? existing.status;
      const responseJson =
        patch.response_json !== undefined || patch.response !== undefined
          ? toJsonString(patch.response_json ?? patch.response)
          : existing.response_json;
      const errorJson =
        patch.error_json !== undefined || patch.error !== undefined
          ? toJsonString(patch.error_json ?? patch.error)
          : existing.error_json;

      db.prepare(`
        UPDATE jobs
        SET status = ?, response_json = ?, error_json = ?, updated_at = ?
        WHERE jobid = ?
      `).run(status, responseJson, errorJson, updatedAt, jobid);

      return this.get(jobid);
    },

    stats() {
      const rows = db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all();
      const byStatus = {};
      let total = 0;
      for (const row of rows) {
        byStatus[row.status] = row.count;
        total += row.count;
      }
      return { total, byStatus };
    },
  };

  const assets = {
    upsert(asset) {
      const createdAt = asset.created_at ?? nowIso();
      db.prepare(`
        INSERT INTO assets (media_id, email, project_id, media_type, is_upload, local_path, remote_url, url_expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET
          email = COALESCE(excluded.email, assets.email),
          project_id = COALESCE(excluded.project_id, assets.project_id),
          media_type = COALESCE(excluded.media_type, assets.media_type),
          is_upload = COALESCE(excluded.is_upload, assets.is_upload),
          local_path = COALESCE(excluded.local_path, assets.local_path),
          remote_url = COALESCE(excluded.remote_url, assets.remote_url),
          url_expires_at = COALESCE(excluded.url_expires_at, assets.url_expires_at)
      `).run(
        asset.media_id,
        asset.email,
        asset.project_id ?? null,
        asset.media_type ?? null,
        asset.is_upload ? 1 : 0,
        asset.local_path ?? null,
        asset.remote_url ?? null,
        asset.url_expires_at ?? null,
        createdAt,
      );
      return this.get(asset.media_id);
    },

    get(mediaId) {
      return db.prepare('SELECT * FROM assets WHERE media_id = ?').get(mediaId) ?? null;
    },

    list(filters = {}) {
      const clauses = [];
      const params = [];
      if (filters.email) {
        clauses.push('email = ?');
        params.push(filters.email);
      }
      if (filters.projectId) {
        clauses.push('project_id = ?');
        params.push(filters.projectId);
      }
      if (filters.mediaType) {
        clauses.push('media_type = ?');
        params.push(filters.mediaType);
      }
      if (filters.isUpload !== undefined) {
        clauses.push('is_upload = ?');
        params.push(filters.isUpload ? 1 : 0);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      return db.prepare(`SELECT * FROM assets ${where} ORDER BY created_at DESC`).all(...params);
    },

    delete(mediaId) {
      const info = db.prepare('DELETE FROM assets WHERE media_id = ?').run(mediaId);
      return info.changes > 0;
    },

    deleteMany(mediaIds) {
      if (!Array.isArray(mediaIds) || mediaIds.length === 0) {
        return 0;
      }
      return runInTransaction(db, () => {
        const stmt = db.prepare('DELETE FROM assets WHERE media_id = ?');
        let deleted = 0;
        for (const id of mediaIds) {
          deleted += stmt.run(id).changes;
        }
        return deleted;
      });
    },
  };

  const chats = {
    upsert(chat) {
      const updatedAt = chat.updated_at ?? nowIso();
      db.prepare(`
        INSERT INTO chats (chat_id, email, project_id, title, status, approval_mode, pending_approval_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET
          email = COALESCE(excluded.email, chats.email),
          project_id = COALESCE(excluded.project_id, chats.project_id),
          title = COALESCE(excluded.title, chats.title),
          status = COALESCE(excluded.status, chats.status),
          approval_mode = COALESCE(excluded.approval_mode, chats.approval_mode),
          pending_approval_json = excluded.pending_approval_json,
          updated_at = excluded.updated_at
      `).run(
        chat.chat_id,
        chat.email,
        chat.project_id ?? null,
        chat.title ?? null,
        chat.status ?? 'idle',
        chat.approval_mode ?? 'ask',
        toJsonString(chat.pending_approval_json ?? chat.pendingApproval),
        updatedAt,
      );
      return this.get(chat.chat_id);
    },

    get(chatId) {
      return db.prepare('SELECT * FROM chats WHERE chat_id = ?').get(chatId) ?? null;
    },

    list(filters = {}) {
      const clauses = [];
      const params = [];
      if (filters.email) {
        clauses.push('email = ?');
        params.push(filters.email);
      }
      if (filters.projectId) {
        clauses.push('project_id = ?');
        params.push(filters.projectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      return db.prepare(`SELECT * FROM chats ${where} ORDER BY updated_at DESC`).all(...params);
    },

    update(chatId, patch) {
      const existing = this.get(chatId);
      if (!existing) {
        return null;
      }
      const pending =
        patch.pending_approval_json !== undefined || patch.pendingApproval !== undefined
          ? (patch.pending_approval_json ?? patch.pendingApproval)
          : existing.pending_approval_json;
      return this.upsert({
        ...existing,
        ...patch,
        chat_id: chatId,
        pending_approval_json: pending,
        updated_at: nowIso(),
      });
    },

    delete(chatId) {
      return runInTransaction(db, () => {
        db.prepare('DELETE FROM sse_events WHERE chat_id = ?').run(chatId);
        const info = db.prepare('DELETE FROM chats WHERE chat_id = ?').run(chatId);
        return info.changes > 0;
      });
    },
  };

  const sseEvents = {
    append(chatId, eventType, payload = null) {
      const createdAt = nowIso();
      const info = db.prepare(`
        INSERT INTO sse_events (chat_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(chatId, eventType, toJsonString(payload), createdAt);
      return db.prepare('SELECT * FROM sse_events WHERE id = ?').get(info.lastInsertRowid);
    },

    listAfter(chatId, afterId = 0) {
      return db
        .prepare('SELECT * FROM sse_events WHERE chat_id = ? AND id > ? ORDER BY id ASC')
        .all(chatId, afterId);
    },

    deleteByChat(chatId) {
      const info = db.prepare('DELETE FROM sse_events WHERE chat_id = ?').run(chatId);
      return info.changes;
    },
  };

  const heals = {
    create(heal) {
      const createdAt = heal.created_at ?? nowIso();
      db.prepare(`
        INSERT INTO heals (heal_id, jobid, control_key, status, aria_snapshot, screenshot_path, candidate_json, error_text, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        heal.heal_id,
        heal.jobid,
        heal.control_key,
        heal.status ?? 'pending',
        heal.aria_snapshot ?? null,
        heal.screenshot_path ?? null,
        toJsonString(heal.candidate_json ?? heal.candidate),
        heal.error_text ?? null,
        createdAt,
      );
      return this.get(heal.heal_id);
    },

    get(healId) {
      return db.prepare('SELECT * FROM heals WHERE heal_id = ?').get(healId) ?? null;
    },

    listPending() {
      return db.prepare("SELECT * FROM heals WHERE status = 'pending' ORDER BY created_at ASC").all();
    },

    listByJob(jobid) {
      return db.prepare('SELECT * FROM heals WHERE jobid = ? ORDER BY created_at ASC').all(jobid);
    },

    update(healId, patch) {
      const existing = this.get(healId);
      if (!existing) {
        return null;
      }
      const status = patch.status ?? existing.status;
      const candidateJson =
        patch.candidate_json !== undefined || patch.candidate !== undefined
          ? toJsonString(patch.candidate_json ?? patch.candidate)
          : existing.candidate_json;
      const errorText = patch.error_text !== undefined ? patch.error_text : existing.error_text;

      db.prepare(`
        UPDATE heals
        SET status = ?, candidate_json = ?, error_text = ?
        WHERE heal_id = ?
      `).run(status, candidateJson, errorText, healId);

      return this.get(healId);
    },
  };

  return {
    db,
    accounts,
    jobs,
    assets,
    chats,
    sseEvents,
    heals,
    close() {
      db.close();
    },
  };
}

/**
 * Initialize SQLite database in WAL mode with foreign keys enabled,
 * create all 6 tables idempotently, and seed the default account if empty.
 */
export function initDb(dbPath = DEFAULT_DB_PATH, options = {}) {
  const resolvedDbPath = dbPath === ':memory:'
    ? ':memory:'
    : path.resolve(PACKAGE_ROOT, dbPath);
  if (resolvedDbPath !== ':memory:') {
    const dir = path.dirname(resolvedDbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(resolvedDbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  // In-memory heal waiters never survive a process restart, so expire stale pending rows.
  db.prepare("UPDATE heals SET status = 'expired', error_text = 'Expired on process restart' WHERE status = 'pending'").run();

  const repos = createRepositories(db);

  if (options.config !== false) {
    const cfg = options.config ?? loadConfig();
    if (cfg?.expectedAccount) {
      const existingExpected = repos.accounts.get(cfg.expectedAccount);
      const currentDefault = repos.accounts.getDefault();
      if (!existingExpected || !currentDefault || currentDefault.email !== cfg.expectedAccount) {
        if (
          currentDefault &&
          currentDefault.email !== cfg.expectedAccount &&
          currentDefault.status === 'seeded'
        ) {
          repos.accounts.delete(currentDefault.email);
        }
        repos.accounts.upsert({
          email: cfg.expectedAccount,
          user_data_dir: existingExpected?.user_data_dir ?? cfg.chromeUserDataDir ?? null,
          cdp_port: existingExpected?.cdp_port ?? cfg.cdpPort ?? 9223,
          tier: existingExpected?.tier ?? null,
          credits: existingExpected?.credits ?? null,
          status: existingExpected?.status ?? 'seeded',
          is_default: 1,
        });
      }
    }
  }

  return repos;
}
