// Integration tests against real database engines (run in CI by .github/workflows/integration.yml).
// Each engine runs in Docker (ci/engines.sh) and its client tools are wrappers that exec into the container,
// so Vaultbase drives exactly the tools it would use in production. Skipped unless VB_IT=1.
//   VB_IT=1 VB_IT_ENGINES=mysql,postgres node --test test/integration/engines.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ON = process.env.VB_IT === '1';
const ENGINES = (process.env.VB_IT_ENGINES || 'mysql,mariadb,postgres,mongodb,mssql,firebird,redis,valkey').split(',').map((s) => s.trim()).filter(Boolean);
const want = (e) => ON && ENGINES.includes(e);
const S3 = process.env.VB_IT_S3_ENDPOINT || '';

// Everything lives under /tmp, which every engine container mounts at the same path.
const root = ON ? fs.mkdtempSync('/tmp/vb-it-') : '';
const PORT = 21000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, cookie = '';

async function api(method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-vaultbase': '1', cookie }, body: body ? JSON.stringify(body) : undefined });
  for (const c of r.headers.getSetCookie?.() || []) if (c.startsWith('vb_session=')) cookie = c.split(';')[0];
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJob(id, timeout = 600000) {
  const t = Date.now();
  for (;;) {
    const { data } = await api('GET', `/api/v1/jobs/${id}`);
    if (['completed', 'failed', 'cancelled'].includes(data.status)) {
      if (data.status !== 'completed') console.log(`--- job ${id} (${data.kind}) ${data.status}: ${data.error}\n` + (await api('GET', `/api/v1/jobs/${id}/logs`)).data.map((l) => `  ${l.level} ${l.message}`).join('\n'));
      return data;
    }
    if (Date.now() - t > timeout) throw new Error('Job timeout ' + id);
    await sleep(500);
  }
}
const ok = (job, what) => assert.equal(job.status, 'completed', `${what}: ${job.error}`);

/** Run a client tool (a wrapper on PATH) and return trimmed stdout. */
function sh(bin, args, { input, env } = {}) {
  try {
    return execFileSync(bin, args, { input, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (e) { throw new Error(`${bin} ${args.join(' ').slice(0, 200)} failed: ${e.stderr || e.message}`); }
}
const lastNumber = (s) => Number((String(s).match(/-?\d+(?=\D*$)/) || [NaN])[0]);

// ---------------------------------------------------------------- engines
const mysqlLike = (type, port, client) => ({
  server: { type, host: '127.0.0.1', port, username: 'root', password: 'root' },
  db: 'app', native: true, pitr: type === 'mysql', selective: true, mask: true,
  sql(db, q) { return sh(client, ['-h127.0.0.1', `-P${port}`, '-uroot', '-N', '-B', ...(db ? [db] : []), '-e', q], { env: { MYSQL_PWD: 'root' } }); },
  create(db) { this.sql(null, `DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\``); this.sql(db, 'CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(100), email VARCHAR(200)); CREATE TABLE notes (id INT PRIMARY KEY, body TEXT)'); },
  seed(db, n, start = 0) {
    this.sql(db, `${type === 'mysql' ? 'SET SESSION cte_max_recursion_depth = 1000000; ' : 'SET SESSION max_recursive_iterations = 1000000; '}INSERT INTO items (id, name, email) WITH RECURSIVE s(i) AS (SELECT ${start} UNION ALL SELECT i + 1 FROM s WHERE i < ${start + n - 1}) SELECT i, CONCAT('item ', i), CONCAT('person', i, '@corp.test') FROM s`);
  },
  count(db, t = 'items') { return lastNumber(this.sql(db, `SELECT COUNT(*) FROM \`${t}\``)); },
  sample(db) { return this.sql(db, 'SELECT email FROM items ORDER BY id LIMIT 1'); },
});

const pg = {
  server: { type: 'postgres', host: '127.0.0.1', port: 5432, username: 'postgres', password: 'postgres', sslmode: 'disable' },
  db: 'app', native: 'physical', selective: true, mask: true, snapshotPhysical: true,
  sql(db, q, port = 5432) { return sh('psql', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', db || 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', q], { env: { PGPASSWORD: 'postgres' } }); },
  create(db) { this.sql(null, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); this.sql(null, `CREATE DATABASE "${db}"`); this.sql(db, 'CREATE TABLE items (id int PRIMARY KEY, name text, email text); CREATE TABLE notes (id serial PRIMARY KEY, body text)'); },
  seed(db, n, start = 0) { this.sql(db, `INSERT INTO items SELECT i, 'item ' || i, 'person' || i || '@corp.test' FROM generate_series(${start}, ${start + n - 1}) i`); },
  count(db, t = 'items', port) { return lastNumber(this.sql(db, `SELECT COUNT(*) FROM "${t}"`, port)); },
  sample(db) { return this.sql(db, 'SELECT email FROM items ORDER BY id LIMIT 1'); },
};

const mongoUri = (db) => `mongodb://127.0.0.1:27017/${db}?directConnection=true`;
const mongo = {
  server: { type: 'mongodb', host: '127.0.0.1', port: 27017, uri: 'mongodb://127.0.0.1:27017/?directConnection=true' },
  db: 'app', native: true, pitr: true, selective: true, mask: true,
  js(db, code) { return sh('mongosh', ['--quiet', mongoUri(db), '--eval', code]); },
  create(db) { this.js(db, 'db.dropDatabase(); db.createCollection("items"); db.createCollection("notes")'); },
  seed(db, n, start = 0) { this.js(db, `const d = []; for (let i = ${start}; i < ${start + n}; i++) d.push({ _id: i, name: 'item ' + i, email: 'person' + i + '@corp.test' }); db.items.insertMany(d)`); },
  count(db, t = 'items') { return lastNumber(this.js(db, `print(db.getCollection(${JSON.stringify(t)}).countDocuments({}))`)); },
  sample(db) { return this.js(db, 'print(db.items.find().sort({_id: 1}).limit(1).next().email)'); },
};

const MSSQL_PW = 'Vaultbase!2026';
const mssql = {
  server: { type: 'mssql', host: '127.0.0.1', port: 1433, username: 'sa', password: MSSQL_PW, trust_server_certificate: true, native_share_server_path: '/tmp/vb-mssql-share', native_share_local_path: '/tmp/vb-mssql-share' },
  db: 'app', native: true, pitr: true, mask: true, logical: !!process.env.VB_IT_SQLPACKAGE,
  sql(db, q) { return sh('sqlcmd', ['-S', '127.0.0.1,1433', '-U', 'sa', '-C', '-b', '-h', '-1', '-W', ...(db ? ['-d', db] : []), '-Q', 'SET NOCOUNT ON; ' + q], { env: { SQLCMDPASSWORD: MSSQL_PW } }); },
  create(db) {
    this.sql(null, `IF DB_ID('${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}]; END; CREATE DATABASE [${db}]; ALTER DATABASE [${db}] SET RECOVERY FULL`);
    this.sql(db, 'CREATE TABLE items (id int PRIMARY KEY, name nvarchar(100), email nvarchar(200)); CREATE TABLE notes (id int PRIMARY KEY, body nvarchar(max))');
  },
  seed(db, n, start = 0) { this.sql(db, `INSERT INTO items SELECT v.i, CONCAT('item ', v.i), CONCAT('person', v.i, '@corp.test') FROM (SELECT TOP (${n}) ${start} - 1 + ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b) v`); },
  count(db, t = 'items') { return lastNumber(this.sql(db, `SELECT COUNT(*) FROM [${t}]`)); },
  sample(db) { return this.sql(db, 'SELECT TOP 1 email FROM items ORDER BY id'); },
};

const FB_DIR = '/var/lib/firebird/data';
const firebird = {
  server: { type: 'firebird', host: '127.0.0.1', port: 3050, username: 'SYSDBA', password: 'masterkey', paths: [`${FB_DIR}/app.fdb`] },
  db: `${FB_DIR}/app.fdb`, target: (k) => `${FB_DIR}/restored-${k}.fdb`,
  isql(db, q) { return sh('isql', ['-q', `127.0.0.1/3050:${db}`], { input: q + '\n', env: { ISC_USER: 'SYSDBA', ISC_PASSWORD: 'masterkey' } }); },
  create(db) {
    sh('isql', ['-q'], { input: `CREATE DATABASE '127.0.0.1/3050:${db}' USER 'SYSDBA' PASSWORD 'masterkey';\nCREATE TABLE items (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(100), email VARCHAR(200));\nCOMMIT;\n`, env: { ISC_USER: 'SYSDBA', ISC_PASSWORD: 'masterkey' } });
  },
  seed(db, n, start = 0) {
    this.isql(db, `SET TERM ^ ;\nEXECUTE BLOCK AS DECLARE i INTEGER = ${start}; BEGIN WHILE (i < ${start + n}) DO BEGIN INSERT INTO items VALUES (:i, 'item ' || :i, 'person' || :i || '@corp.test'); i = i + 1; END END^\nSET TERM ; ^\nCOMMIT;`);
  },
  count(db) { return lastNumber(this.isql(db, 'SET HEADING OFF; SELECT COUNT(*) FROM items;')); },
};

const redisLike = (type, port, cliName) => ({
  server: { type, host: '127.0.0.1', port, format: 'logical', db_index: 0 },
  db: 'db0', target: (k) => 'db' + (1 + ['full', 'inc', 'diff', 'snap'].indexOf(k)), keysFilter: true, snapshotRestorable: false, // snapshots are RDB files
  cli(db, ...args) { return sh(cliName, ['-p', String(port), '-n', db.slice(2), ...args]); },
  create(db) { this.cli(db, 'FLUSHDB'); },
  seed(db, n, start = 0) { this.cli(db, 'EVAL', "for i = tonumber(ARGV[1]), tonumber(ARGV[2]) do redis.call('SET', 'item:' .. i, 'v' .. i) end return 1", '0', String(start), String(start + n - 1)); },
  count(db) { return lastNumber(this.cli(db, 'DBSIZE')); },
});

const E = {
  mysql: mysqlLike('mysql', 3306, 'mysql'),
  mariadb: mysqlLike('mariadb', 3307, 'mariadb'),
  postgres: pg, mongodb: mongo, mssql, firebird,
  redis: redisLike('redis', 6379, 'redis-cli'),
  valkey: redisLike('valkey', 6380, 'valkey-cli'),
};

// ---------------------------------------------------------------- lifecycle
let volumeId;
const servers = {};

before(async () => {
  if (!ON) return;
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(root, 'data'), APP_URL: BASE, UPLOAD_RETRY_DELAYS: '1', WORKER_CONCURRENCY: '2', TZ: 'UTC' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/health')).ok) break; } catch { /* booting */ } await sleep(200); }
  assert.equal((await api('POST', '/api/auth/setup', { name: 'CI', email: 'ci@example.com', password: 'integration-secret', org_name: 'CI' })).status, 201);
  const v = await api('POST', '/api/v1/volumes', { name: 'Local', type: 'local', path: path.join(root, 'volume') });
  assert.equal(v.status, 201, JSON.stringify(v.data)); volumeId = v.data.id;
});
after(() => { proc?.kill(); });

async function server(name) {
  if (servers[name]) return servers[name];
  const s = await api('POST', '/api/v1/database-servers', { name: `${name} (CI)`, ...E[name].server });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  const t = await api('POST', `/api/v1/database-servers/${s.data.id}/test`);
  assert.equal(t.data.ok, true, `${name} connection test: ${JSON.stringify(t.data)}`);
  return (servers[name] = s.data.id);
}
async function plan(name, strategy, extra = {}) {
  const e = E[name];
  const p = await api('POST', '/api/v1/backup-plans', {
    server_id: await server(name), name: `${name} ${strategy}`, databases: [e.db], volume_ids: [volumeId], compression: 'zstd', strategy,
    schedules: [{ type: 'full', cron: '0 3 * * 0' }], retention: { mode: 'count', count: 50 }, ...extra,
  });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  return p.data.id;
}
async function backup(planId, type) {
  const r = await api('POST', `/api/v1/backup-plans/${planId}/run`, { type });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const job = await waitJob(r.data[0].id); ok(job, `${type} backup`);
  return (await api('GET', `/api/v1/snapshots/${job.snapshot_id}`)).data;
}
async function restore(id, serverId, target, options) {
  const r = await api('POST', `/api/v1/snapshots/${id}/restore`, { target_server_id: serverId, target_database: target, options });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  return waitJob(r.data.id);
}
const targetName = (name, k) => E[name].target?.(k) || `r_${k}`;
const clockGap = () => sleep(2200); // binlog and oplog times have one-second resolution

// ---------------------------------------------------------------- delta strategy: every engine, every type
for (const name of Object.keys(E)) {
  test(`${name}: delta full / incremental / differential / snapshot restore`, { skip: !want(name) }, async () => {
    const e = E[name];
    if (name === 'mssql' && !e.logical) return; // logical SQL Server backups need sqlpackage (VB_IT_SQLPACKAGE=1)
    e.create(e.db); e.seed(e.db, 3000);
    const planId = await plan(name, 'delta');
    const full = await backup(planId, 'full');
    e.seed(e.db, 200, 3000);
    const inc = await backup(planId, 'incremental');
    assert.equal(inc.backup_type, 'incremental');
    e.seed(e.db, 300, 3200);
    const diff = await backup(planId, 'differential');
    assert.equal(diff.base_id, full.id);
    const snap = await backup(planId, 'snapshot');
    const sid = await server(name);
    const cases = [['full', full, 3000], ['inc', inc, 3200], ['diff', diff, 3500]];
    if (!e.snapshotPhysical && e.snapshotRestorable !== false) cases.push(['snap', snap, 3500]);
    for (const [k, s, n] of cases) {
      const target = targetName(name, k);
      ok(await restore(s.id, sid, target), `${name} restore ${k}`);
      assert.equal(e.count(target), n, `${name}: rows after restoring ${k}`);
    }
  });
}

// ---------------------------------------------------------------- native chains and point-in-time recovery
for (const name of ['mysql', 'mariadb', 'mongodb', 'mssql']) {
  test(`${name}: native chain${E[name].pitr ? ' and point-in-time restore' : ''}`, { skip: !want(name) }, async () => {
    const e = E[name]; const db = 'native_app';
    e.create(db); e.seed(db, 1000);
    const p = await api('POST', '/api/v1/backup-plans', {
      server_id: await server(name), name: `${name} native`, databases: [db], volume_ids: [volumeId], compression: 'gzip', options: { compression_level: 9 }, strategy: 'native',
      schedules: [{ type: 'full', cron: '0 3 * * 0' }], retention: { mode: 'count', count: 50 },
    });
    assert.equal(p.status, 201, JSON.stringify(p.data));
    const sid = await server(name);
    const full = await backup(p.data.id, 'full');
    assert.equal(full.method, 'native');
    e.seed(db, 100, 1000);
    const inc1 = await backup(p.data.id, 'incremental');
    await clockGap();
    e.seed(db, 100, 1100);
    await clockGap();
    const mark = new Date().toISOString(); // 1200 rows exist here
    await clockGap();
    e.seed(db, 100, 1200);
    const inc2 = await backup(p.data.id, 'incremental');
    assert.equal(inc2.parent_id, inc1.id);

    // replay the whole chain in place
    ok(await restore(inc2.id, sid, db), `${name} native chain restore`);
    assert.equal(e.count(db), 1300);

    // a drill restores under a scratch name: it must pick a restore point that can be restored there
    const dr = await api('POST', '/api/v1/drills', { name: `${name} native drill`, source_server_id: sid, source_database: db, target_server_id: sid, target_database: 'native_drill', checks: [{ kind: 'min_tables', value: 1 }] });
    assert.equal(dr.status, 201, JSON.stringify(dr.data));
    const dj = await waitJob((await api('POST', `/api/v1/drills/${dr.data.id}/run`)).data.id);
    ok(dj, `${name} drill of a native plan`);
    assert.equal(dj.result.passed, true, JSON.stringify(dj.result));

    if (!e.pitr) return;
    const info = await api('GET', `/api/v1/pitr?server_id=${sid}&database=${db}`);
    assert.ok(info.data.windows.length >= 1, JSON.stringify(info.data));
    const res = await api('GET', `/api/v1/pitr/resolve?server_id=${sid}&database=${db}&time=${encodeURIComponent(mark)}`);
    assert.equal(res.data.mode, 'log', JSON.stringify(res.data));
    const r = await api('POST', '/api/v1/pitr/restore', { server_id: sid, database: db, time: mark, target_server_id: sid, target_database: db });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    ok(await waitJob(r.data.id), `${name} point-in-time restore`);
    assert.equal(e.count(db), 1200, `${name}: rows at ${mark}`);

    // capture_latest: back up what is not yet in a backup, then restore to now
    e.seed(db, 50, 2000);
    await clockGap();
    const now = new Date().toISOString();
    const r2 = await api('POST', '/api/v1/pitr/restore', { server_id: sid, database: db, time: now, target_server_id: sid, target_database: db, capture_latest: true });
    assert.equal(r2.status, 202, JSON.stringify(r2.data));
    assert.ok(r2.data.waits_for);
    ok(await waitJob(r2.data.id), `${name} capture-latest restore`);
    assert.equal(e.count(db), 1250);
  });
}

test('postgres: native physical chain starts as a working cluster', { skip: !want('postgres') }, async () => {
  const e = pg;
  e.create('physical'); e.sql('physical', 'INSERT INTO items SELECT i, \'n\' || i, \'e\' FROM generate_series(1, 500) i');
  const planId = await api('POST', '/api/v1/backup-plans', {
    server_id: await server('postgres'), name: 'pg native', databases: ['physical'], volume_ids: [volumeId], compression: 'zstd', strategy: 'native',
    schedules: [{ type: 'full', cron: '0 3 * * 0' }], retention: { mode: 'count', count: 50 },
  }).then((r) => { assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data.id; });
  await backup(planId, 'full');
  e.sql('physical', 'INSERT INTO items SELECT i, \'n\' || i, \'e\' FROM generate_series(501, 800) i');
  await sleep(1500); // let the WAL summarizer catch up
  const inc = await backup(planId, 'incremental');
  const dataDir = path.join(root, 'pgdata');
  ok(await restore(inc.id, await server('postgres'), 'physical', { target_data_dir: dataDir }), 'pg physical restore');
  assert.ok(fs.existsSync(path.join(dataDir, 'PG_VERSION')));
  if (process.env.VB_IT_PGCHECK !== '1') return;
  // Start a throwaway PostgreSQL on the reconstructed directory and read the data back.
  execFileSync('sudo', ['chown', '-R', '999:999', dataDir]);
  execFileSync('sudo', ['chmod', '700', dataDir]);
  execFileSync('docker', ['run', '-d', '--name', 'vb-pgcheck', '--network', 'host', '-v', `${dataDir}:/var/lib/postgresql/data`, 'postgres:17', '-c', 'port=5433']);
  try {
    let n;
    for (let i = 0; i < 60; i++) { try { n = e.count('physical', 'items', 5433); break; } catch { await sleep(1000); } }
    assert.equal(n, 800, 'restored cluster has every committed row');
  } finally { execFileSync('docker', ['rm', '-f', 'vb-pgcheck']); }
});

// ---------------------------------------------------------------- selective restores and masking
for (const name of ['mysql', 'postgres', 'mongodb']) {
  test(`${name}: table-level restore (replace and side by side) and masking`, { skip: !want(name) }, async () => {
    const e = E[name]; const db = 'sel_app';
    e.create(db); e.seed(db, 400);
    // a value with a backslash: PostgreSQL's text::bytea would read it as an escape and fail the masking
    if (name === 'postgres') e.sql(db, "UPDATE items SET email = 'odd\\name@corp.test' WHERE id = 7");
    if (name === 'mysql') e.sql(db, "UPDATE items SET email = 'odd\\\\name@corp.test' WHERE id = 7");
    const planId = await plan(name, 'delta', { databases: [db] });
    const full = await backup(planId, 'full');
    const sid = await server(name);
    // break one table, then bring only that one back
    if (name === 'mongodb') e.js(db, 'db.items.deleteMany({ _id: { $gte: 100 } }); db.notes.insertOne({ _id: 1, body: "keep" })');
    else { e.sql(db, 'DELETE FROM items WHERE id >= 100'); e.sql(db, "INSERT INTO notes (id, body) VALUES (1, 'keep')"); }
    ok(await restore(full.id, sid, db, { tables: ['items'] }), `${name} table restore`);
    assert.equal(e.count(db), 400);
    assert.equal(e.count(db, 'notes'), 1, 'other tables are left alone');
    ok(await restore(full.id, sid, db, { tables: ['items'], rename_suffix: '_copy' }), `${name} side-by-side restore`);
    assert.equal(e.count(db, 'items_copy'), 400);
    // masked copy for staging
    ok(await restore(full.id, sid, 'masked_app', { mask: [{ table: 'items', column: 'email', method: 'email' }, { table: 'items', column: 'name', method: 'redact' }] }), `${name} masked restore`);
    assert.equal(e.count('masked_app'), 400);
    const email = e.sample('masked_app');
    assert.doesNotMatch(email, /corp\.test/, 'emails are masked');
    assert.match(email, /example\.invalid/);
  });
}

// A table whose name needs quoting, so the chosen names reach every dump tool intact.
const ODD = {
  mysql: { create: 'CREATE TABLE `order lines` (id INT PRIMARY KEY); INSERT INTO `order lines` VALUES (1), (2), (3)', drop: 'DROP TABLE `order lines`', schema: '' },
  mariadb: { create: 'CREATE TABLE `order lines` (id INT PRIMARY KEY); INSERT INTO `order lines` VALUES (1), (2), (3)', drop: 'DROP TABLE `order lines`', schema: '' },
  postgres: { create: 'CREATE TABLE "order lines" (id int PRIMARY KEY); INSERT INTO "order lines" VALUES (1), (2), (3)', drop: 'DROP TABLE "order lines"', schema: 'public.' },
  mssql: { create: 'CREATE TABLE [order lines] (id int PRIMARY KEY); INSERT INTO [order lines] VALUES (1), (2), (3)', drop: 'DROP TABLE [order lines]', schema: 'dbo.' },
};
for (const name of ['mysql', 'mariadb', 'postgres', 'mssql']) {
  test(`${name}: plan that backs up only chosen tables`, { skip: !want(name) }, async () => {
    const e = E[name]; const db = 'part_app';
    if (name === 'mssql' && !e.logical) return; // logical SQL Server backups need sqlpackage (VB_IT_SQLPACKAGE=1)
    e.create(db); e.seed(db, 300); e.sql(db, ODD[name].create);
    const chosen = [ODD[name].schema + 'items', ODD[name].schema + 'order lines'];
    const sid = await server(name);
    const listed = await api('GET', `/api/v1/database-servers/${sid}/tables?database=${db}`);
    for (const t of [...chosen, ODD[name].schema + 'notes']) assert.ok(listed.data.includes(t), `table list has ${t}: ${JSON.stringify(listed.data)}`);
    const native = await api('POST', '/api/v1/backup-plans', { server_id: sid, databases: [db], volume_ids: [volumeId], strategy: 'native', options: { include_tables: { [db]: chosen } } });
    assert.equal(native.status, 422, 'native engine logs cannot back up only some tables');
    const planId = await plan(name, 'delta', { databases: [db], options: { include_tables: { [db]: chosen } } });
    const preview = await api('POST', `/api/v1/database-servers/${sid}/preview`, { database: db, options: { include_tables: { [db]: chosen } } });
    assert.match(String(preview.data.command), /order lines/, `preview names the chosen tables: ${JSON.stringify(preview.data)}`);

    const full = await backup(planId, 'full');
    assert.deepEqual(full.meta.tables, chosen);
    e.seed(db, 50, 300);
    const inc = await backup(planId, 'incremental');
    assert.equal(inc.backup_type, 'incremental');
    assert.deepEqual(inc.meta.tables, chosen);

    // a whole restore of a partial backup replaces only its tables, even when asked to drop the database
    e.sql(db, 'DELETE FROM items WHERE id >= 100');
    e.sql(db, "INSERT INTO notes (id, body) VALUES (1, 'keep')");
    ok(await restore(inc.id, sid, db, { drop: true }), `${name} partial restore`);
    assert.equal(e.count(db), 350, 'chosen table is back to the backup');
    assert.equal(e.count(db, 'order lines'), 3, 'chosen table with an odd name is restored');
    assert.equal(e.count(db, 'notes'), 1, 'tables outside the backup are left alone');

    // into a new database: only the chosen tables have rows
    ok(await restore(full.id, sid, 'part_copy', {}), `${name} partial restore into a new database`);
    assert.equal(e.count('part_copy'), 300);
    assert.equal(e.count('part_copy', 'order lines'), 3);
    // SQL Server packages carry every table's structure (empty); the dump engines leave unchosen tables out
    if (name === 'mssql') assert.equal(e.count('part_copy', 'notes'), 0, 'unchosen table is created empty');
    else assert.throws(() => e.count('part_copy', 'notes'), 'the table that was not chosen is not in the backup');

    // a chosen table that no longer exists fails the backup instead of being skipped
    e.sql(db, ODD[name].drop);
    const r = await api('POST', `/api/v1/backup-plans/${planId}/run`, { type: 'full' });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal((await waitJob(r.data[0].id)).status, 'failed', 'a dropped chosen table fails the backup');
    e.sql(db, ODD[name].create);

    if (name === 'mssql') {
      // the package would align notes with the backup: a column added since (with data) must never be dropped
      e.sql(db, "ALTER TABLE notes ADD extra nvarchar(50) NULL");
      e.sql(db, "UPDATE notes SET extra = 'added later'");
      const drift = await restore(inc.id, sid, db, {});
      assert.equal(lastNumber(e.sql(db, "SELECT COUNT(*) FROM notes WHERE extra = 'added later'")), 1, `data outside the backup survives (restore ${drift.status}: ${drift.error})`);
      if (drift.status === 'failed') assert.match(drift.error, /changed since this backup/);
    }
  });
}

for (const name of ['redis', 'valkey']) {
  test(`${name}: key-pattern restore`, { skip: !want(name) }, async () => {
    const e = E[name];
    e.create('db0'); e.seed('db0', 50);
    e.cli('db0', 'SET', 'session:1', 'x'); e.cli('db0', 'SET', 'session:2', 'y');
    const planId = await plan(name, 'delta', { databases: ['db0'] });
    const full = await backup(planId, 'full');
    e.create('db9');
    ok(await restore(full.id, await server(name), 'db9', { tables: ['session:*'] }), `${name} key restore`);
    assert.equal(e.count('db9'), 2);
  });
}

// ---------------------------------------------------------------- restore drill against a real engine
test('postgres: restore drill with query checks', { skip: !want('postgres') }, async () => {
  const sid = await server('postgres');
  const d = await api('POST', '/api/v1/drills', {
    name: 'pg drill', source_server_id: sid, source_database: 'app', target_server_id: sid, target_database: 'drill_scratch',
    checks: [{ kind: 'min_tables', value: 2 }, { kind: 'query', sql: 'SELECT COUNT(*) FROM items', op: '>=', value: 3500 }, { kind: 'max_age_hours', value: 6 }],
  });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  const job = await waitJob((await api('POST', `/api/v1/drills/${d.data.id}/run`)).data.id);
  ok(job, 'drill');
  assert.equal(job.result.passed, true, JSON.stringify(job.result));
  assert.equal(pg.sql(null, "SELECT COUNT(*) FROM pg_database WHERE datname = 'drill_scratch'"), '0', 'scratch database dropped');
});

// ---------------------------------------------------------------- S3 + Object Lock (MinIO)
test('S3 volume with Object Lock keeps backups immutable', { skip: !(ON && S3 && want('postgres')) }, async () => {
  const { S3Client, CreateBucketCommand } = await import('@aws-sdk/client-s3');
  const creds = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };
  const s3 = new S3Client({ endpoint: S3, region: 'us-east-1', forcePathStyle: true, credentials: creds });
  await s3.send(new CreateBucketCommand({ Bucket: 'vb-locked', ObjectLockEnabledForBucket: true })).catch((err) => { if (!/BucketAlready/.test(err.name)) throw err; });
  const v = await api('POST', '/api/v1/volumes', {
    name: 'Locked', type: 's3', bucket: 'vb-locked', prefix: 'ci', region: 'us-east-1', endpoint: S3, force_path_style: true,
    access_key_id: creds.accessKeyId, secret_access_key: creds.secretAccessKey, object_lock_mode: 'GOVERNANCE', object_lock_days: 1, bandwidth_limit_mbps: 200,
  });
  assert.equal(v.status, 201, JSON.stringify(v.data));
  const t = await api('POST', `/api/v1/volumes/${v.data.id}/test`);
  assert.equal(t.data.ok, true, JSON.stringify(t.data));
  const planId = await plan('postgres', 'delta', { volume_ids: [v.data.id], name: 'pg locked' });
  const s = await backup(planId, 'full');
  assert.ok(s.copies[0].immutable_until, 'copy records its lock');
  const del = await api('DELETE', `/api/v1/snapshots/${s.id}`);
  assert.equal(del.data.skipped, 1, 'immutable backups are not deleted');
  const target = 'from_s3';
  ok(await restore(s.id, await server('postgres'), target), 'restore from S3');
  assert.equal(pg.count(target), 3500);
});
