// End-to-end: boots the server against a temp data dir and exercises backups of every type with SQLite
// (the only engine that needs no external CLI), restores, chain reconstruction, retention and deletion.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultbase-e2e-'));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const dbFile = path.join(root, 'app.db');
const volDir = path.join(root, 'volume');
let proc, cookie = '';

async function api(method, url, body, headers = {}) {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-vaultbase': '1', cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const set = r.headers.getSetCookie?.() || [];
  for (const c of set) if (c.startsWith('vb_session=')) cookie = c.split(';')[0];
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJob(id, timeout = 30000) {
  const t = Date.now();
  for (;;) {
    const { data } = await api('GET', `/api/v1/jobs/${id}`);
    if (['completed', 'failed', 'cancelled'].includes(data.status)) {
      if (data.status !== 'completed') { const logs = await api('GET', `/api/v1/jobs/${id}/logs`); console.log(logs.data.map((l) => l.message).join('\n')); }
      return data;
    }
    if (Date.now() - t > timeout) throw new Error('Job timeout ' + id);
    await sleep(250);
  }
}
function seed(rows, start = 0) {
  const d = new DatabaseSync(dbFile);
  d.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT, payload TEXT)');
  const st = d.prepare('INSERT INTO items (id, name, payload) VALUES (?, ?, ?)');
  d.exec('BEGIN');
  for (let i = start; i < start + rows; i++) st.run(i, 'item ' + i, 'x'.repeat(200) + i);
  d.exec('COMMIT'); d.close();
}
const count = (file) => { const d = new DatabaseSync(file, { readOnly: true }); const n = d.prepare('SELECT COUNT(*) n FROM items').get().n; d.close(); return n; };

before(async () => {
  seed(20000);
  // VB_TEST_BINARY=dist/vaultbase(.exe) runs the same suite against the standalone executable.
  const bin = process.env.VB_TEST_BINARY ? [path.resolve(process.env.VB_TEST_BINARY), ['server']] : [process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js']];
  proc = spawn(bin[0], bin[1], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(root, 'data'), APP_URL: BASE, UPLOAD_RETRY_DELAYS: '1', WORKER_CONCURRENCY: '2', METRICS_TOKEN: 'test-metrics-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch { /* booting */ } await sleep(200); }
  throw new Error('server did not start');
});
after(() => { proc?.kill(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows locks */ } });

let serverId, volumeId, planId;
const ids = {};

test('setup, login state, meta', async () => {
  assert.equal((await api('GET', '/api/auth/state')).data.setup_required, true);
  const r = await api('POST', '/api/auth/setup', { name: 'Admin', email: 'admin@example.com', password: 'supersecret', org_name: 'Acme' });
  assert.equal(r.status, 201);
  const s = await api('GET', '/api/auth/state');
  assert.equal(s.data.user.email, 'admin@example.com');
  assert.ok(s.data.abilities.includes('manage-users'));
  const m = await api('GET', '/api/v1/meta');
  assert.ok(m.data.db_types.postgres && m.data.volume_types.s3 && m.data.backup_types.differential);
});

test('CSRF header is required for cookie sessions', async () => {
  const r = await fetch(BASE + '/api/v1/volumes', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
  assert.equal(r.status, 403);
});

test('create volume, server, plan', async () => {
  const v = await api('POST', '/api/v1/volumes', { name: 'Local', type: 'local', path: volDir });
  assert.equal(v.status, 201, JSON.stringify(v.data)); volumeId = v.data.id;
  assert.equal((await api('POST', `/api/v1/volumes/${volumeId}/test`)).data.ok, true);
  const s = await api('POST', '/api/v1/database-servers', { name: 'App SQLite', type: 'sqlite', paths: [dbFile] });
  assert.equal(s.status, 201, JSON.stringify(s.data)); serverId = s.data.id;
  const t = await api('POST', `/api/v1/database-servers/${serverId}/test`);
  assert.equal(t.data.ok, true, JSON.stringify(t.data));
  assert.deepEqual((await api('GET', `/api/v1/database-servers/${serverId}/databases`)).data, [dbFile]);
  const p = await api('POST', '/api/v1/backup-plans', {
    server_id: serverId, name: 'Nightly', databases: [dbFile], volume_ids: [volumeId], compression: 'zstd', encrypted: true, strategy: 'delta',
    schedules: [{ type: 'full', cron: '0 2 * * 0' }, { type: 'differential', cron: '0 2 * * 1-6' }, { type: 'incremental', cron: '0 * * * *' }],
    retention: { mode: 'gfs', daily: 7, weekly: 4, monthly: 12, snapshots_keep: 2 },
  });
  assert.equal(p.status, 201, JSON.stringify(p.data)); planId = p.data.id;
  assert.ok(p.data.schedules[0].next);
  const bad = await api('POST', '/api/v1/backup-plans', { server_id: serverId, databases: [dbFile], volume_ids: [volumeId], strategy: 'native' });
  assert.equal(bad.status, 422);
  // choosing tables is for MySQL, MariaDB and PostgreSQL; an empty choice means the whole database
  const partial = await api('PATCH', `/api/v1/backup-plans/${planId}`, { options: { include_tables: { [dbFile]: ['items'] } } });
  assert.equal(partial.status, 422, JSON.stringify(partial.data));
  assert.match(partial.data.error, /only supported for MySQL, MariaDB, PostgreSQL and SQL Server/);
  const whole = await api('PATCH', `/api/v1/backup-plans/${planId}`, { options: { include_tables: { [dbFile]: [] } } });
  assert.equal(whole.status, 200, JSON.stringify(whole.data));
  assert.equal(whole.data.options.include_tables, undefined);
  const tables = await api('GET', `/api/v1/database-servers/${serverId}/tables?database=${encodeURIComponent(dbFile)}`);
  assert.equal(tables.status, 200, 'plan editors can list tables');
});

async function run(type) {
  const r = await api('POST', `/api/v1/backup-plans/${planId}/run`, { type });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const job = await waitJob(r.data[0].id);
  assert.equal(job.status, 'completed', job.error);
  return (await api('GET', `/api/v1/snapshots/${job.snapshot_id}`)).data;
}

test('incremental without a full is promoted to full', async () => {
  const s = await run('incremental');
  assert.equal(s.backup_type, 'full'); assert.equal(s.method, 'dump'); assert.ok(s.encrypted);
  ids.full = s.id;
});

test('incremental, differential and snapshot chain', async () => {
  seed(500, 20000);
  const inc1 = await run('incremental');
  assert.equal(inc1.backup_type, 'incremental'); assert.equal(inc1.method, 'delta'); assert.equal(inc1.parent_id, ids.full);
  const full = (await api('GET', `/api/v1/snapshots/${ids.full}`)).data;
  assert.ok(inc1.size < full.size, `incremental (${inc1.size}) should be smaller than full (${full.size})`);
  ids.inc1 = inc1.id;

  seed(500, 20500);
  const inc2 = await run('incremental');
  assert.equal(inc2.parent_id, ids.inc1); assert.equal(inc2.chain.length, 3);
  ids.inc2 = inc2.id;

  seed(500, 21000);
  const diff = await run('differential');
  assert.equal(diff.backup_type, 'differential'); assert.equal(diff.parent_id, ids.full); assert.equal(diff.chain.length, 2);
  ids.diff = diff.id;

  const inc3 = await run('incremental');
  assert.equal(inc3.parent_id, ids.diff); assert.equal(inc3.chain.length, 3);
  ids.inc3 = inc3.id;

  const snap = await run('snapshot');
  assert.equal(snap.backup_type, 'snapshot'); assert.equal(snap.method, 'snapshot');
  ids.snap = snap.id;
});

test('restore each type into new files and verify row counts', async () => {
  const cases = [['full', 20000], ['inc1', 20500], ['inc2', 21000], ['diff', 21500], ['inc3', 21500], ['snap', 21500]];
  for (const [k, expected] of cases) {
    const target = path.join(root, `restored-${k}.db`);
    const r = await api('POST', `/api/v1/snapshots/${ids[k]}/restore`, { target_server_id: serverId, target_database: target });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    const job = await waitJob(r.data.id);
    assert.equal(job.status, 'completed', `${k}: ${job.error}`);
    assert.equal(count(target), expected, `row count after restoring ${k}`);
  }
});

test('raw download reconstructs the exact database file', async () => {
  const r = await fetch(`${BASE}/api/v1/snapshots/${ids.inc2}/download?format=raw`, { headers: { cookie } });
  assert.equal(r.status, 200);
  const file = path.join(root, 'dl.sqlite');
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  assert.equal(count(file), 21000);
  const a = await fetch(`${BASE}/api/v1/snapshots/${ids.full}/download`, { headers: { cookie } });
  assert.equal(a.status, 200);
  assert.match(a.headers.get('content-disposition'), /\.sqlite\.zst\.enc/);
});

test('deleting a base requires cascade', async () => {
  const r = await api('DELETE', `/api/v1/snapshots/${ids.full}`);
  assert.equal(r.status, 409);
});

test('locking protects a chain, unlocking allows cascade delete', async () => {
  await api('POST', `/api/v1/snapshots/${ids.inc1}/lock`, { locked: true });
  const full = (await api('GET', `/api/v1/snapshots/${ids.full}`)).data;
  assert.equal(full.locked, true, 'locking inc1 locks its base');
  const r = await api('DELETE', `/api/v1/snapshots/${ids.inc3}`);
  assert.equal(r.status, 202);
  await waitJob(r.data.job_id);
  assert.equal((await api('GET', `/api/v1/snapshots/${ids.inc3}`)).status, 404);
});

test('verify files flags missing artifacts', async () => {
  const snap = (await api('GET', `/api/v1/snapshots/${ids.snap}`)).data;
  fs.rmSync(path.join(volDir, snap.copies[0].path));
  const j = await api('POST', '/api/v1/verify-files');
  await waitJob(j.data.id);
  assert.equal((await api('GET', `/api/v1/snapshots/${ids.snap}`)).data.file_missing, true);
  const dash = await api('GET', '/api/v1/dashboard');
  assert.equal(dash.data.missing, 1);
  assert.ok(dash.data.by_type.length >= 3);
});

test('API tokens, roles and MCP', async () => {
  const t = await api('POST', '/api/v1/tokens', { name: 'ci' });
  assert.equal(t.status, 201);
  const H = { authorization: 'Bearer ' + t.data.token, cookie: '' };
  const list = await fetch(BASE + '/api/v1/database-servers', { headers: H });
  assert.equal(list.status, 200);
  const mcp = await fetch(BASE + '/mcp', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_backups', arguments: { limit: 3 } } }) });
  const mj = await mcp.json();
  assert.equal(JSON.parse(mj.result.content[0].text).length, 3);
  const roles = await api('GET', '/api/v1/roles');
  assert.deepEqual(roles.data.filter((r) => r.is_system).map((r) => r.name).sort(), ['admin', 'member', 'operator', 'viewer']);
});

test('2FA enrolment and login challenge', async () => {
  const { totp } = await import('../src/crypto.js');
  const setup = await api('POST', '/api/v1/profile/2fa/setup');
  const en = await api('POST', '/api/v1/profile/2fa/enable', { code: totp(setup.data.secret) });
  assert.equal(en.data.recovery_codes.length, 8);
  await api('POST', '/api/auth/logout'); cookie = '';
  const l = await api('POST', '/api/auth/login', { email: 'admin@example.com', password: 'supersecret' });
  assert.equal(l.data.two_factor_required, true);
  assert.equal((await api('GET', '/api/v1/profile')).status, 401);
  assert.equal((await api('POST', '/api/auth/2fa', { code: en.data.recovery_codes[0] })).status, 200);
  assert.equal((await api('GET', '/api/v1/profile')).status, 200);
});

// ---------------------------------------------------------------- added features
const counts = (file, table) => { const d = new DatabaseSync(file, { readOnly: true }); try { return d.prepare(`SELECT COUNT(*) n FROM "${table}"`).get().n; } finally { d.close(); } };
const tablesOf = (file) => { const d = new DatabaseSync(file, { readOnly: true }); try { return d.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name").all().map((r) => r.name); } finally { d.close(); } };
async function restoreJob(id, body) {
  const r = await api('POST', `/api/v1/snapshots/${id}/restore`, body);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  return waitJob(r.data.id);
}

test('table-level restore replaces one table and leaves the rest alone', async () => {
  const d = new DatabaseSync(dbFile); d.exec('CREATE INDEX IF NOT EXISTS items_name ON items(name)'); d.close();
  const base = (await run('full')).id; ids.withIndex = base;
  const target = path.join(root, 'selective.db');
  const t = new DatabaseSync(target);
  t.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, payload TEXT); INSERT INTO items VALUES (1, \'stale\', \'x\'); CREATE TABLE keepme (v TEXT); INSERT INTO keepme VALUES (\'live\');');
  t.close();
  const job = await restoreJob(base, { target_server_id: serverId, target_database: target, options: { tables: ['items'] } });
  assert.equal(job.status, 'completed', job.error);
  assert.equal(counts(target, 'items'), count(dbFile));
  assert.equal(counts(target, 'keepme'), 1, 'other tables survive');
  assert.ok(tablesOf(target).includes('items_name'), 'indexes come along');
});

test('table-level restore side by side with a suffix', async () => {
  const target = path.join(root, 'selective.db');
  const job = await restoreJob(ids.withIndex, { target_server_id: serverId, target_database: target, options: { tables: 'items', rename_suffix: '_restored' } });
  assert.equal(job.status, 'completed', job.error);
  assert.equal(counts(target, 'items_restored'), count(dbFile));
  assert.ok(tablesOf(target).includes('items_name_restored'));
  const bad = await api('POST', `/api/v1/snapshots/${ids.withIndex}/restore`, { target_server_id: serverId, target_database: target, options: { tables: ['items'], rename_suffix: 'no spaces!' } });
  assert.equal(bad.status, 422);
});

test('masked restore rewrites sensitive columns', async () => {
  const target = path.join(root, 'masked.db');
  const job = await restoreJob(ids.withIndex, { target_server_id: serverId, target_database: target, options: { mask: [{ table: 'items', column: 'name', method: 'email' }, { table: 'items', column: 'payload', method: 'hash' }] } });
  assert.equal(job.status, 'completed', job.error);
  const d = new DatabaseSync(target, { readOnly: true });
  const rows = d.prepare('SELECT name, payload FROM items LIMIT 50').all();
  const distinct = d.prepare('SELECT COUNT(DISTINCT payload) n FROM items').get().n;
  d.close();
  assert.ok(rows.every((r) => /^user_[0-9a-f]{10}@example\.invalid$/.test(r.name)), rows[0].name);
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.payload)));
  assert.equal(distinct, count(dbFile), 'hash keeps values distinct');
  const bad = await api('POST', `/api/v1/snapshots/${ids.withIndex}/restore`, { target_server_id: serverId, target_database: target, options: { mask: [{ table: 'items', column: 'name', method: 'scramble' }] } });
  assert.equal(bad.status, 422);
});

test('restore drills pass, fail and clean up', async () => {
  const scratch = path.join(root, 'drill.db');
  const good = await api('POST', '/api/v1/drills', {
    name: 'Nightly proof', source_server_id: serverId, source_database: dbFile, target_server_id: serverId, target_database: scratch, cron: '0 5 * * *',
    checks: [{ kind: 'min_tables', value: 1 }, { kind: 'query', sql: 'SELECT COUNT(*) FROM items', op: '>=', value: 20000 }, { kind: 'max_age_hours', value: 2 }],
  });
  assert.equal(good.status, 201, JSON.stringify(good.data));
  assert.ok(good.data.next);
  const run1 = await api('POST', `/api/v1/drills/${good.data.id}/run`);
  const j1 = await waitJob(run1.data.id);
  assert.equal(j1.status, 'completed', j1.error);
  assert.equal(j1.result.passed, true);
  assert.equal(j1.result.checks.length, 4);
  assert.ok(j1.result.tables.find((t) => t.name === 'items').rows >= 20000);
  assert.equal(fs.existsSync(scratch), false, 'scratch copy dropped');

  const bad = await api('POST', '/api/v1/drills', { name: 'Wrong count', source_server_id: serverId, source_database: dbFile, target_server_id: serverId, target_database: scratch, checks: [{ kind: 'query', sql: 'SELECT COUNT(*) FROM items', op: '=', value: 5 }] });
  const j2 = await waitJob((await api('POST', `/api/v1/drills/${bad.data.id}/run`)).data.id);
  assert.equal(j2.status, 'failed');
  assert.match(j2.error, /1 check\(s\) failed/);
  const list = (await api('GET', '/api/v1/drills')).data;
  assert.equal(list.find((x) => x.id === good.data.id).last_status, 'passed');
  assert.equal(list.find((x) => x.id === bad.data.id).last_status, 'failed');
  const writes = await api('POST', '/api/v1/drills', { name: 'w', source_server_id: serverId, source_database: dbFile, target_server_id: serverId, target_database: dbFile, checks: [] });
  assert.equal(writes.status, 422, 'target must differ from source');
  const dash = (await api('GET', '/api/v1/dashboard')).data;
  assert.equal(dash.drills.n, 2); assert.equal(dash.drills.failed, 1);
});

test('replica volumes, copy to volume and self-healing copies', async () => {
  const vol2Dir = path.join(root, 'volume2');
  const v2 = await api('POST', '/api/v1/volumes', { name: 'Offsite', type: 'local', path: vol2Dir, bandwidth_limit_mbps: 400 });
  assert.equal(v2.status, 201, JSON.stringify(v2.data));
  const p = await api('PATCH', `/api/v1/backup-plans/${planId}`, { replica_volume_ids: [v2.data.id], replicate_existing: false });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const s = await run('incremental');
  // the replica copy is its own job, queued once the backup finished
  let snap;
  for (let i = 0; i < 80; i++) { snap = (await api('GET', `/api/v1/snapshots/${s.id}`)).data; if (snap.copies.length === 2 && snap.copies.every((c) => c.status === 'uploaded')) break; await sleep(250); }
  assert.deepEqual(snap.copies.map((c) => c.status), ['uploaded', 'uploaded']);
  assert.ok(fs.existsSync(path.join(vol2Dir, snap.copies.find((c) => c.volume_id === v2.data.id).path)));

  // copy an older incremental: its whole chain comes along
  const c = await api('POST', '/api/v1/snapshots-copy', { ids: [ids.inc2], volume_id: v2.data.id });
  assert.equal(c.status, 202);
  assert.equal((await waitJob(c.data.id)).status, 'completed');
  for (const id of [ids.full, ids.inc1, ids.inc2]) assert.equal((await api('GET', `/api/v1/snapshots/${id}`)).data.copies.length, 2);

  // lose the primary copy of inc2: verification marks it missing and the repair job rewrites it from the replica
  const inc2 = (await api('GET', `/api/v1/snapshots/${ids.inc2}`)).data;
  const primary = path.join(volDir, inc2.copies.find((x) => x.volume_id === volumeId).path);
  fs.rmSync(primary);
  await waitJob((await api('POST', '/api/v1/verify-files')).data.id);
  let healed = false;
  for (let i = 0; i < 80 && !healed; i++) { healed = fs.existsSync(primary); if (!healed) await sleep(250); }
  assert.ok(healed, 'missing copy was repaired');
  const target = path.join(root, 'from-repaired.db');
  assert.equal((await restoreJob(ids.inc2, { target_server_id: serverId, target_database: target })).status, 'completed');
  assert.equal(count(target), 21000);
  await api('PATCH', `/api/v1/backup-plans/${planId}`, { replica_volume_ids: [] });
});

test('point-in-time restore falls back to the closest earlier restore point', async () => {
  const info = await api('GET', `/api/v1/pitr?server_id=${serverId}&database=${encodeURIComponent(dbFile)}`);
  assert.equal(info.data.engine, false);
  assert.ok(info.data.restore_points.length >= 3);
  const inc1 = (await api('GET', `/api/v1/snapshots/${ids.inc1}`)).data;
  const inc2 = (await api('GET', `/api/v1/snapshots/${ids.inc2}`)).data;
  const t = new Date((Date.parse(inc1.created_at) + Date.parse(inc2.created_at)) / 2).toISOString();
  const prev = await api('GET', `/api/v1/pitr/resolve?server_id=${serverId}&database=${encodeURIComponent(dbFile)}&time=${t}`);
  assert.equal(prev.data.mode, 'point'); assert.equal(prev.data.snapshot.id, ids.inc1);
  const target = path.join(root, 'pitr.db');
  const r = await api('POST', '/api/v1/pitr/restore', { server_id: serverId, database: dbFile, time: t, target_server_id: serverId, target_database: target });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const job = await waitJob(r.data.id);
  assert.equal(job.status, 'completed', job.error);
  assert.equal(count(target), 20500);
  const early = await api('POST', '/api/v1/pitr/restore', { server_id: serverId, database: dbFile, time: '2001-01-01T00:00:00Z', target_server_id: serverId, target_database: target });
  assert.equal(early.status, 422);
});

test('compression level is validated and used', async () => {
  const bad = await api('PATCH', `/api/v1/backup-plans/${planId}`, { options: { compression_level: 40 } });
  assert.equal(bad.status, 422);
  const ok = await api('PATCH', `/api/v1/backup-plans/${planId}`, { options: { compression_level: 19 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await run('snapshot')).status, 'completed');
});

test('storage forecast and Prometheus metrics', async () => {
  const f = await api('GET', '/api/v1/storage-forecast');
  assert.equal(f.status, 200);
  assert.ok(f.data.series.length >= 1);
  assert.ok(f.data.volumes.some((v) => v.name === 'Local' && v.used > 0));
  assert.equal((await fetch(BASE + '/metrics')).status, 401);
  const t = await api('POST', '/api/v1/tokens', { name: 'prometheus' });
  const m = await fetch(BASE + '/metrics', { headers: { authorization: 'Bearer ' + t.data.token } });
  assert.equal(m.status, 200);
  const text = await m.text();
  assert.match(text, /^# TYPE vaultbase_backup_last_success_timestamp_seconds gauge$/m);
  assert.match(text, /vaultbase_backup_last_status\{org="Acme",plan="Nightly",server="App SQLite",database="[^"]+",type="full"\} 1/);
  assert.match(text, /vaultbase_drill_last_passed\{org="Acme",drill="Nightly proof"\} 1/);
  assert.match(text, /vaultbase_volume_used_bytes\{org="Acme",volume="Offsite",type="local"\} \d+/);
  const g = await fetch(BASE + '/metrics', { headers: { authorization: 'Bearer test-metrics-token' } });
  assert.equal(g.status, 200, 'METRICS_TOKEN works too');
});

// ---------------------------------------------------------------- regressions found in review
test('redis drills reject a tables check (redis has no tables)', async () => {
  const r = await api('POST', '/api/v1/database-servers', { name: 'Cache', type: 'redis', host: '127.0.0.1', port: 6399, format: 'logical' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const body = { name: 'cache drill', source_server_id: r.data.id, source_database: 'db0', target_server_id: r.data.id, target_database: 'db9' };
  const bad = await api('POST', '/api/v1/drills', { ...body, checks: [{ kind: 'min_tables', value: 1 }] });
  assert.equal(bad.status, 422);
  assert.match(bad.data.error, /no tables/);
  const good = await api('POST', '/api/v1/drills', { ...body, checks: [{ kind: 'query', sql: 'DBSIZE', op: '>', value: 0 }] });
  assert.equal(good.status, 201, JSON.stringify(good.data));
  await api('DELETE', `/api/v1/drills/${good.data.id}`);
  await api('DELETE', `/api/v1/database-servers/${r.data.id}`);
});

test('self-healing rewrites a missing copy only on the volume it went missing from', async () => {
  const aDir = path.join(root, 'vol-a'), bDir = path.join(root, 'vol-b');
  const va = (await api('POST', '/api/v1/volumes', { name: 'Vol A', type: 'local', path: aDir })).data;
  const vb = (await api('POST', '/api/v1/volumes', { name: 'Vol B', type: 'local', path: bDir })).data;
  const s1 = await run('snapshot'), s2 = await run('snapshot');
  assert.equal((await waitJob((await api('POST', '/api/v1/snapshots-copy', { ids: [s1.id], volume_id: va.id })).data.id)).status, 'completed');
  assert.equal((await waitJob((await api('POST', '/api/v1/snapshots-copy', { ids: [s2.id], volume_id: vb.id })).data.id)).status, 'completed');
  const p1 = s1.copies[0].path, p2 = s2.copies[0].path;
  fs.rmSync(path.join(volDir, p1)); // s1 lives on primary + A: lose the primary copy
  fs.rmSync(path.join(bDir, p2)); //   s2 lives on primary + B: lose the B copy
  await waitJob((await api('POST', '/api/v1/verify-files')).data.id);
  let healed = false;
  for (let i = 0; i < 120 && !healed; i++) { healed = fs.existsSync(path.join(volDir, p1)) && fs.existsSync(path.join(bDir, p2)); if (!healed) await sleep(250); }
  assert.ok(healed, 'both missing copies were rewritten');
  await sleep(1000);
  const vols = async (id) => (await api('GET', `/api/v1/snapshots/${id}`)).data.copies.map((c) => c.volume_id).sort();
  assert.deepEqual(await vols(s1.id), [volumeId, va.id].sort(), 's1 was not spread to volume B');
  assert.deepEqual(await vols(s2.id), [volumeId, vb.id].sort(), 's2 was not spread to volume A');
  assert.equal(fs.existsSync(path.join(bDir, p1)), false);
  assert.equal(fs.existsSync(path.join(aDir, p2)), false);
});

test('an immutable backup keeps its chain through deletes and retention', async () => {
  const full = await run('full');
  seed(50, 30000);
  const inc = await run('incremental');
  assert.equal(inc.parent_id, full.id);
  // Object Lock on a local volume is not possible: mark the incremental's copy as locked the way an S3 upload would.
  const meta = new DatabaseSync(path.join(root, 'data', 'vaultbase.sqlite'), { timeout: 5000 });
  meta.prepare('UPDATE snapshot_copies SET immutable_until = ? WHERE snapshot_id = ?').run(new Date(Date.now() + 86400000).toISOString(), inc.id);
  meta.close();
  const del = await api('DELETE', `/api/v1/snapshots/${full.id}?cascade=true`);
  assert.equal(del.status, 202);
  assert.equal(del.data.queued, 0, 'the base of an immutable incremental is not deleted');
  assert.equal(del.data.skipped, 2);
  // retention: keep only the newest restore point, yet the immutable incremental and its full survive
  assert.equal((await api('PATCH', `/api/v1/backup-plans/${planId}`, { retention: { mode: 'count', count: 1 } })).status, 200);
  const newest = await run('full');
  for (let i = 0; i < 40; i++) { const j = (await api('GET', '/api/v1/jobs?kind=delete_snapshots&status=running')).data; if (!j?.data?.length) break; await sleep(250); }
  await sleep(500);
  for (const id of [full.id, inc.id, newest.id]) assert.equal((await api('GET', `/api/v1/snapshots/${id}`)).status, 200, `${id} kept`);
  const target = path.join(root, 'from-immutable.db');
  assert.equal((await restoreJob(inc.id, { target_server_id: serverId, target_database: target })).status, 'completed', 'the immutable incremental still restores');
});

test('malformed request bodies are refused with 4xx, never a crash', async () => {
  const snap = (await api('GET', '/api/v1/snapshots?per_page=1')).data.data[0];
  const drill = { name: 'bad', source_server_id: serverId, source_database: dbFile, target_server_id: serverId, target_database: path.join(root, 'bad.db') };
  const cases = [
    ['POST', '/api/v1/drills', { ...drill, checks: 'abc' }],
    ['POST', '/api/v1/drills', { ...drill, checks: [null] }],
    ['POST', '/api/v1/drills', { ...drill, options: { mask: 'x' } }],
    ['POST', '/api/v1/drills', { ...drill, options: { mask: [null] } }],
    ['POST', '/api/v1/drills', { ...drill, target_database: { a: 1 } }],
    ['POST', `/api/v1/snapshots/${snap.id}/restore`, { options: 'abc' }],
    ['POST', `/api/v1/snapshots/${snap.id}/restore`, { options: { tables: 5 } }],
    ['POST', '/api/v1/pitr/restore', { server_id: serverId, database: {}, time: new Date().toISOString() }],
    ['POST', '/api/v1/pitr/restore', { server_id: serverId, database: dbFile, time: new Date().toISOString(), options: { mask: 'x' } }],
    ['POST', '/api/v1/snapshots-copy', { ids: 'abc', volume_id: volumeId }],
    ['POST', '/api/v1/snapshots/bulk-delete', { ids: { a: 1 } }],
    ['POST', '/api/v1/backup-plans', { server_id: serverId, databases: 'x', volume_ids: [volumeId] }],
    ['POST', '/api/v1/backup-plans', { server_id: serverId, databases: [dbFile], volume_ids: [volumeId], schedules: [null] }],
    ['POST', '/api/v1/backup-plans', { server_id: serverId, databases: [dbFile], volume_ids: [volumeId], schedules: [{ type: 'constructor', cron: '0 1 * * *' }] }],
    ['POST', '/api/v1/backup-plans', { server_id: serverId, databases: [dbFile], volume_ids: [volumeId], compression: 'toString' }],
    ['POST', '/api/v1/database-servers', { name: 'x', type: 'constructor' }],
    ['POST', '/api/v1/users', { email: 'x@example.com', role_id: { a: 1 } }],
    ['POST', '/api/v1/users', { email: 'not-an-email' }],
    ['POST', '/api/v1/roles', { name: 'r', abilities: 'x' }],
    ['POST', '/api/v1/profile/password', { current_password: 5, password: null }],
    ['GET', '/api/v1/pitr/resolve?server_id[a]=1&time=2020-01-01'],
  ];
  for (const [m, u, b] of cases) {
    const r = await api(m, u, b);
    assert.ok(r.status >= 400 && r.status < 500, `${m} ${u} ${JSON.stringify(b)} -> ${r.status} ${JSON.stringify(r.data)}`);
  }
});

test('a missing id never matches an arbitrary row', async () => {
  // repo.get(table, undefined) used to drop the condition and return the first row of the table
  const call = async (name, args) => {
    const r = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return r.data.result;
  };
  const drills = (await api('GET', '/api/v1/drills')).data;
  assert.ok(drills.length, 'a drill exists');
  const r = await call('run_drill', {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not found/i);
  assert.equal((await call('restore_backup', {})).isError, true);
  assert.equal((await call('run_backup', {})).isError, true);
  assert.equal((await api('POST', '/api/v1/pitr/restore', { database: dbFile, time: new Date().toISOString() })).status, 404);
  // a user added without a role gets the documented default (member), not whichever role was created first
  const u = await api('POST', '/api/v1/users', { email: 'norole@example.com', name: 'No Role', password: 'supersecret3' });
  assert.equal(u.status, 201, JSON.stringify(u.data));
  const listed = (await api('GET', '/api/v1/users')).data.find((x) => x.email === 'norole@example.com');
  assert.equal(listed.role, 'member');
});

test('a partial PATCH keeps the fields it leaves out', async () => {
  const before = (await api('GET', `/api/v1/database-servers/${serverId}`)).data;
  const p = await api('PATCH', `/api/v1/database-servers/${serverId}`, { name: 'Renamed SQLite' });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.name, 'Renamed SQLite');
  assert.deepEqual(p.data.options, before.options);
  // the volume holds backups, so its path may not change: renaming alone must still work
  const v = await api('PATCH', `/api/v1/volumes/${volumeId}`, { name: 'Renamed volume' });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.config.path, volDir);
  const ch = await api('POST', '/api/v1/notification-channels', { name: 'hook', type: 'webhook', url: 'http://127.0.0.1:9/x', events: ['backup_failed'] });
  assert.equal(ch.status, 201, JSON.stringify(ch.data));
  const ch2 = await api('PATCH', `/api/v1/notification-channels/${ch.data.id}`, { enabled: false });
  assert.equal(ch2.status, 200, JSON.stringify(ch2.data));
  assert.equal(ch2.data.config.url, 'http://127.0.0.1:9/x');
  assert.equal(ch2.data.enabled, false);
});

test('only a super admin can change hook scripts', async () => {
  const roles = (await api('GET', '/api/v1/roles')).data;
  const admin = roles.find((r) => r.name === 'admin');
  assert.equal((await api('POST', '/api/v1/users', { email: 'orgadmin@example.com', name: 'Org Admin', password: 'supersecret4', role_id: admin.id })).status, 201);
  let c2 = '';
  const api2 = async (method, url, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-vaultbase': '1', cookie: c2 }, body: body ? JSON.stringify(body) : undefined });
    for (const c of r.headers.getSetCookie?.() || []) if (c.startsWith('vb_session=')) c2 = c.split(';')[0];
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  assert.equal((await api2('POST', '/api/auth/login', { email: 'orgadmin@example.com', password: 'supersecret4' })).status, 200);
  assert.equal((await api2('PUT', '/api/v1/settings', { pre_backup_hook: 'echo pwned' })).status, 403);
  const cur = (await api2('GET', '/api/v1/settings')).data;
  // other settings stay editable, and sending the hooks back unchanged is fine
  const ok = await api2('PUT', '/api/v1/settings', { ...cur, notify_on_success: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await api('PUT', '/api/v1/settings', { pre_backup_hook: '' })).status, 200, 'the super admin can');
  assert.equal((await api('PUT', '/api/v1/settings', { notify_on_success: false })).status, 200);
});

test('a server reached through an agent cannot back up to a local volume', async () => {
  const ag = await api('POST', '/api/v1/agents', { name: 'edge' });
  assert.equal(ag.status, 201);
  const srv = await api('POST', '/api/v1/database-servers', { name: 'Edge', type: 'sqlite', paths: [dbFile], agent_id: ag.data.id });
  assert.equal(srv.status, 201, JSON.stringify(srv.data));
  const plan = await api('POST', '/api/v1/backup-plans', { server_id: srv.data.id, databases: [dbFile], volume_ids: [volumeId] });
  assert.equal(plan.status, 422);
  assert.match(plan.data.error, /agent/);
  // binding an agent to a server whose plan writes to a local volume is refused too
  const bind = await api('PATCH', `/api/v1/database-servers/${serverId}`, { agent_id: ag.data.id });
  assert.equal(bind.status, 422);
  assert.match(bind.data.error, /local volume/);
  assert.equal((await api('DELETE', `/api/v1/database-servers/${srv.data.id}`)).status, 204);
});
