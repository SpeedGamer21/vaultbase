import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { seal, unseal, ulid } from './crypto.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;');

const MIGRATIONS = [
  `
  CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT, password_hash TEXT,
    is_super_admin INTEGER NOT NULL DEFAULT 0, totp_secret TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0,
    recovery_codes TEXT, last_login_at TEXT, created_at TEXT);
  CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, abilities TEXT NOT NULL, is_system INTEGER NOT NULL DEFAULT 0, created_at TEXT);
  CREATE TABLE memberships (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, role_id TEXT NOT NULL REFERENCES roles(id),
    created_at TEXT, UNIQUE(user_id, org_id));
  CREATE TABLE oauth_identities (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL, email TEXT, created_at TEXT, UNIQUE(provider, provider_user_id));
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, org_id TEXT,
    pending_2fa INTEGER NOT NULL DEFAULT 0, data TEXT, ip TEXT, user_agent TEXT, created_at TEXT, expires_at TEXT);
  CREATE TABLE password_resets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL, expires_at TEXT, created_at TEXT);
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT, token_hash TEXT NOT NULL UNIQUE,
    last_used_at TEXT, expires_at TEXT, created_at TEXT);
  CREATE TABLE ssh_configs (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT, host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL, auth_type TEXT NOT NULL DEFAULT 'password', secret TEXT,
    compression INTEGER NOT NULL DEFAULT 0, public_key TEXT, created_at TEXT);
  CREATE TABLE agents (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, version TEXT, hostname TEXT, last_seen_at TEXT, created_at TEXT);
  CREATE TABLE volumes (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    type TEXT NOT NULL, config TEXT, secret TEXT, storage_limit INTEGER, created_at TEXT);
  CREATE TABLE servers (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    type TEXT NOT NULL, host TEXT, port INTEGER, username TEXT, secret TEXT, options TEXT,
    ssh_config_id TEXT REFERENCES ssh_configs(id), agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL, created_at TEXT);
  CREATE TABLE plans (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE, name TEXT NOT NULL, databases TEXT, volume_ids TEXT,
    compression TEXT NOT NULL DEFAULT 'gzip', encrypted INTEGER NOT NULL DEFAULT 0, strategy TEXT NOT NULL DEFAULT 'delta',
    schedules TEXT, retention TEXT, options TEXT, enabled INTEGER NOT NULL DEFAULT 1, timeout_minutes INTEGER NOT NULL DEFAULT 360, created_at TEXT);
  CREATE TABLE snapshots (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL, server_id TEXT REFERENCES servers(id) ON DELETE SET NULL,
    server_name TEXT, database_name TEXT, db_type TEXT, backup_type TEXT NOT NULL, method TEXT, chain_key TEXT,
    parent_id TEXT, base_id TEXT, filename TEXT, size INTEGER, raw_size INTEGER, checksum TEXT, compression TEXT,
    encrypted INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, locked INTEGER NOT NULL DEFAULT 0,
    file_missing INTEGER NOT NULL DEFAULT 0, trigger TEXT, meta TEXT, job_id TEXT, error TEXT, duration_ms INTEGER,
    created_at TEXT, completed_at TEXT);
  CREATE INDEX snapshots_chain ON snapshots(chain_key, status, created_at);
  CREATE INDEX snapshots_org ON snapshots(org_id, created_at);
  CREATE TABLE snapshot_copies (
    id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    volume_id TEXT REFERENCES volumes(id) ON DELETE SET NULL, path TEXT, status TEXT NOT NULL, error TEXT, verified_at TEXT, created_at TEXT);
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, org_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, title TEXT, lock_key TEXT,
    snapshot_id TEXT, server_id TEXT, payload TEXT, result TEXT, progress REAL, error TEXT, agent_id TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, heartbeat_at TEXT,
    created_by TEXT, run_after TEXT, created_at TEXT, started_at TEXT, finished_at TEXT);
  CREATE INDEX jobs_status ON jobs(status, created_at);
  CREATE TABLE job_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, level TEXT, message TEXT, created_at TEXT);
  CREATE INDEX job_logs_job ON job_logs(job_id, id);
  CREATE TABLE scheduled_restores (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    source_server_id TEXT REFERENCES servers(id) ON DELETE CASCADE, source_database TEXT,
    target_server_id TEXT REFERENCES servers(id) ON DELETE CASCADE, target_database TEXT, cron TEXT NOT NULL,
    options TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, created_at TEXT);
  CREATE TABLE notification_channels (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    type TEXT NOT NULL, config TEXT, secret TEXT, events TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT);
  CREATE TABLE settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY(org_id, key));
  CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT, user_id TEXT, action TEXT, target TEXT, details TEXT, ip TEXT, created_at TEXT);
  `,
  `
  ALTER TABLE snapshot_copies ADD COLUMN immutable_until TEXT;
  ALTER TABLE plans ADD COLUMN replica_volume_ids TEXT;
  CREATE TABLE drills (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL,
    source_server_id TEXT REFERENCES servers(id) ON DELETE CASCADE, source_database TEXT,
    target_server_id TEXT REFERENCES servers(id) ON DELETE CASCADE, target_database TEXT, cron TEXT,
    checks TEXT, options TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, last_status TEXT, last_result TEXT,
    last_job_id TEXT, created_at TEXT);
  CREATE TABLE usage_samples (org_id TEXT NOT NULL, volume_id TEXT NOT NULL, day TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(org_id, volume_id, day));
  `,
  // 3: a restore into a native chain's own database starts a new timeline: the next backup of that chain must be a full.
  `CREATE TABLE chain_barriers (chain_key TEXT PRIMARY KEY, at TEXT NOT NULL);`,
];

function migrate() {
  const { user_version: v } = db.prepare('PRAGMA user_version').get();
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try { db.exec(MIGRATIONS[i]); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}
migrate();

// Column meta: json columns are (de)serialised, enc columns are sealed with APP_KEY.
const META = {
  users: { json: ['recovery_codes'], enc: ['totp_secret'] },
  roles: { json: ['abilities'] },
  sessions: { json: ['data'] },
  ssh_configs: { enc: ['secret'] },
  volumes: { json: ['config'], enc: ['secret'] },
  servers: { json: ['options'], enc: ['secret'] },
  plans: { json: ['databases', 'volume_ids', 'replica_volume_ids', 'schedules', 'retention', 'options'] },
  snapshots: { json: ['meta'] },
  jobs: { json: ['payload', 'result'] },
  scheduled_restores: { json: ['options'] },
  drills: { json: ['checks', 'options', 'last_result'] },
  notification_channels: { json: ['config', 'events'], enc: ['secret'] },
};
const BOOL = new Set(['is_super_admin', 'totp_enabled', 'pending_2fa', 'compression', 'encrypted', 'locked', 'file_missing', 'enabled', 'cancel_requested', 'is_system']);

export const now = () => new Date().toISOString();

function decode(table, row) {
  if (!row) return null;
  const m = META[table] || {};
  const out = { ...row };
  for (const c of m.json || []) if (out[c] != null) { try { out[c] = JSON.parse(out[c]); } catch { /* keep raw */ } }
  for (const c of m.enc || []) if (out[c] != null) out[c] = unseal(out[c]);
  for (const k of Object.keys(out)) if (BOOL.has(k) && typeof out[k] === 'number' && !(table === 'ssh_configs' && k === 'compression') ) out[k] = !!out[k];
  if (table === 'ssh_configs') out.compression = !!out.compression;
  return out;
}

function encodeValue(table, col, v) {
  const m = META[table] || {};
  if (v === undefined) return null;
  if ((m.enc || []).includes(col)) return v == null ? null : seal(v);
  if ((m.json || []).includes(col)) return v == null ? null : JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

export const q = {
  get: (sql, ...p) => db.prepare(sql).get(...p.map(norm)),
  all: (sql, ...p) => db.prepare(sql).all(...p.map(norm)),
  run: (sql, ...p) => db.prepare(sql).run(...p.map(norm)),
};
function norm(v) { return v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v; }

const scalar = (k, v) => {
  if (v !== null && typeof v === 'object') throw Object.assign(new Error(`Invalid value for ${k}`), { status: 422 });
  return norm(v);
};

/**
 * WHERE clause from {column: value}. A list means IN, null means IS NULL. With strict (get/find, which look
 * up one specific row) an undefined value also means IS NULL, so a missing id matches nothing instead of
 * silently dropping the condition and returning the first row of the table.
 */
function where(obj = {}, strict = false) {
  const keys = Object.keys(obj).filter((k) => strict || obj[k] !== undefined);
  if (!keys.length) return { sql: '', params: [] };
  const parts = [], params = [];
  for (const k of keys) {
    if (obj[k] === null || obj[k] === undefined) parts.push(`${k} IS NULL`);
    else if (Array.isArray(obj[k])) { parts.push(`${k} IN (${obj[k].map(() => '?').join(',') || 'NULL'})`); params.push(...obj[k].map((v) => scalar(k, v))); }
    else { parts.push(`${k} = ?`); params.push(scalar(k, obj[k])); }
  }
  return { sql: ' WHERE ' + parts.join(' AND '), params };
}

export const repo = {
  get(table, id, extra = {}) {
    const w = where({ id, ...extra }, true);
    return decode(table, db.prepare(`SELECT * FROM ${table}${w.sql}`).get(...w.params));
  },
  find(table, cond) {
    const w = where(cond, true);
    return decode(table, db.prepare(`SELECT * FROM ${table}${w.sql} LIMIT 1`).get(...w.params));
  },
  all(table, cond = {}, order = 'created_at DESC', limit) {
    const w = where(cond);
    return db.prepare(`SELECT * FROM ${table}${w.sql}${order ? ' ORDER BY ' + order : ''}${limit ? ' LIMIT ' + Number(limit) : ''}`)
      .all(...w.params).map((r) => decode(table, r));
  },
  query(table, sql, ...params) {
    return db.prepare(sql).all(...params.map(norm)).map((r) => decode(table, r));
  },
  insert(table, obj) {
    const row = { id: obj.id || ulid(), created_at: obj.created_at || now(), ...obj };
    if (table === 'job_logs' || table === 'audit_logs') delete row.id;
    if (table === 'settings') { delete row.id; delete row.created_at; }
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...cols.map((c) => encodeValue(table, c, row[c])));
    return table === 'job_logs' || table === 'audit_logs' || table === 'settings' ? row : repo.get(table, row.id);
  },
  update(table, id, patch) {
    const cols = Object.keys(patch).filter((k) => patch[k] !== undefined && k !== 'id');
    if (!cols.length) return repo.get(table, id);
    db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...cols.map((c) => encodeValue(table, c, patch[c])), id);
    return repo.get(table, id);
  },
  del(table, id) { return db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes; },
  count(table, cond = {}) {
    const w = where(cond);
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}${w.sql}`).get(...w.params).n;
  },
};

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- settings (per organisation) ----------
export const DEFAULT_SETTINGS = {
  post_backup_hook: '',
  pre_backup_hook: '',
  post_restore_hook: '',
  default_compression: 'gzip',
  notify_on_success: false,
  failed_snapshot_retention_days: 14,
};
export function getSettings(orgId) {
  const rows = q.all('SELECT key, value FROM settings WHERE org_id = ?', orgId);
  const s = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, r.key)) continue;
    try { s[r.key] = JSON.parse(r.value); } catch { s[r.key] = r.value; }
  }
  return s;
}
export function putSettings(orgId, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, k)) continue;
    q.run('INSERT INTO settings (org_id, key, value) VALUES (?, ?, ?) ON CONFLICT(org_id, key) DO UPDATE SET value = excluded.value', orgId, k, JSON.stringify(v));
  }
  return getSettings(orgId);
}

export function audit(req, action, target, details) {
  try {
    repo.insert('audit_logs', {
      org_id: req?.org?.id || null, user_id: req?.user?.id || null, action, target: target || null,
      details: details ? JSON.stringify(details) : null, ip: req?.ip || null, created_at: now(),
    });
  } catch { /* audit must never break a request */ }
}
