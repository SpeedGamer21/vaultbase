import { repo, q, audit, getSettings, putSettings } from '../db.js';
import { can } from '../auth.js';
import { randomToken, sha256, seal } from '../crypto.js';
import { DB_TYPES, VOLUME_TYPES, NOTIFY_TYPES, NOTIFY_EVENTS, COMPRESSIONS, STRATEGIES, BACKUP_TYPES, splitFields, validateRequired } from '../schemas.js';
import { driverFor, withConnection, makeCtx } from '../drivers/index.js';
import { testVolume, storageFor } from '../storage/index.js';
import { testSsh, generateKeyPair, fingerprint } from '../ssh.js';
import { sendTo } from '../notify.js';
import { enqueueBackup, enqueueReplicate, events } from '../jobs/service.js';
import { readOnlySql, normalizeIncludedTables } from '../drivers/common.js';
import { COMPRESSION_LEVELS } from '../backup/artifact.js';
import { reloadSchedules, validateCron, nextRuns } from '../jobs/scheduler.js';
import { docRouter, owned, httpError, serializeServer, serializeVolume, serializeChannel, serializeSsh, list, obj, objList } from './util.js';

const COLUMNS = new Set(['host', 'port', 'username']);

function serverFromBody(body, prev) {
  const type = prev?.type || body.type;
  const def = DB_TYPES[type];
  if (!def) throw httpError(422, 'Unknown database type');
  const flat = { ...(body.options || {}), ...body };
  const prevConfig = prev ? { host: prev.host, port: prev.port, username: prev.username, ...(prev.options || {}) } : null;
  const { config, secret } = splitFields(def.fields, flat, prev?.secret || {}, prevConfig);
  validateRequired(def.fields, config, secret);
  const row = { type, name: body.name ?? prev?.name, options: { ...(prev?.options || {}) }, secret };
  if (!row.name) throw httpError(422, 'Name is required');
  for (const [k, v] of Object.entries(config)) { if (COLUMNS.has(k)) row[k] = v; else row.options[k] = v; }
  if (!def.noNetwork && !row.port) row.port = def.defaultPort;
  if (body.ssh_config_id !== undefined) row.ssh_config_id = body.ssh_config_id || null;
  if (body.agent_id !== undefined) row.agent_id = body.agent_id || null;
  return row;
}

async function withServerConn(server, fn) {
  const logs = [];
  const ctx = makeCtx({ log: (l, m) => logs.push(`[${l}] ${m}`) });
  const ssh = server.ssh_config_id ? repo.get('ssh_configs', server.ssh_config_id) : null;
  try { return await withConnection(server, ssh, ctx, (conn) => fn(conn, ctx)); }
  catch (e) { e.logs = logs; throw e; }
  finally { ctx.cleanup(); }
}

const HOOK_KEYS = ['pre_backup_hook', 'post_backup_hook', 'post_restore_hook'];

export function resourcesRoutes(docs) {
  // ---------------- database servers ----------------
  const s = docRouter('/api/v1/database-servers', 'Database servers', docs);
  s.get('/', { summary: 'List database servers' }, (req, res) => {
    const rows = repo.all('servers', { org_id: req.org.id }, 'name ASC').map(serializeServer);
    const stats = q.all("SELECT server_id, COUNT(*) n, SUM(size) bytes, MAX(created_at) last FROM snapshots WHERE org_id = ? AND status = 'completed' GROUP BY server_id", req.org.id);
    res.json(rows.map((r) => ({ ...r, stats: stats.find((x) => x.server_id === r.id) || { n: 0, bytes: 0, last: null } })));
  });
  s.get('/:id', { summary: 'Get a database server' }, (req, res) => res.json(serializeServer(owned('servers', req))));
  s.post('/', { summary: 'Create a database server', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const row = serverFromBody(req.body);
    if (row.ssh_config_id) owned('ssh_configs', req, row.ssh_config_id);
    if (row.agent_id) owned('agents', req, row.agent_id);
    const created = repo.insert('servers', { ...row, org_id: req.org.id });
    audit(req, 'server.create', created.id, { name: created.name });
    res.status(201).json(serializeServer(created));
  });
  s.patch('/:id', { summary: 'Update a database server', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const prev = owned('servers', req);
    const row = serverFromBody(req.body, prev);
    if (row.ssh_config_id) owned('ssh_configs', req, row.ssh_config_id);
    if (row.agent_id) owned('agents', req, row.agent_id);
    if (row.agent_id && row.agent_id !== prev.agent_id) {
      const plan = repo.all('plans', { server_id: prev.id }).find((x) => (x.volume_ids || []).some((id) => repo.get('volumes', id)?.type === 'local'));
      if (plan) throw httpError(422, `The backup plan "${plan.name}" writes to a local volume, which an agent cannot reach: move it to a remote volume first`);
    }
    const up = repo.update('servers', prev.id, row);
    audit(req, 'server.update', up.id);
    res.json(serializeServer(up));
  });
  s.delete('/:id', { summary: 'Delete a database server (backups are kept)', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const srv = owned('servers', req);
    repo.del('servers', srv.id); reloadSchedules();
    audit(req, 'server.delete', srv.id, { name: srv.name });
    res.status(204).end();
  });
  const testHandler = async (req, res, server) => {
    try {
      const r = await withServerConn(server, (conn, ctx) => driverFor(server.type).test(conn, ctx));
      res.json({ ok: true, ...r });
    } catch (e) { res.json({ ok: false, error: e.message, logs: e.logs }); }
  };
  s.post('/test', { summary: 'Test an unsaved server configuration' }, can('manage-database-servers'), async (req, res) => {
    const prev = req.body.id ? owned('servers', req, req.body.id) : null;
    const row = serverFromBody(req.body, prev);
    await testHandler(req, res, row);
  });
  s.post('/:id/test', { summary: 'Test connection' }, (req, res) => testHandler(req, res, owned('servers', req)));
  s.get('/:id/databases', { summary: 'List databases on the server' }, async (req, res) => {
    const server = owned('servers', req);
    try { res.json(await withServerConn(server, (conn, ctx) => driverFor(server.type).listDatabases(conn, ctx))); }
    catch (e) { throw httpError(502, e.message); }
  });
  // Data browser users, and plan editors choosing which tables to back up.
  const canListTables = (req, res, next) => (['use-adminer', 'manage-database-servers'].some((a) => req.abilities?.includes(a)) ? next() : res.status(403).json({ error: 'Missing permission: use-adminer or manage-database-servers' }));
  s.get('/:id/tables', { summary: 'List tables of a database (data browser, backup plan table selection)', ability: 'use-adminer or manage-database-servers' }, canListTables, async (req, res) => {
    const server = owned('servers', req); const d = driverFor(server.type);
    if (!d.listTables) throw httpError(422, 'Not supported for this engine');
    try { res.json(await withServerConn(server, (conn, ctx) => d.listTables(conn, String(req.query.database), ctx))); }
    catch (e) { throw httpError(502, e.message); }
  });
  s.post('/:id/query', { summary: 'Run a query (data browser)', ability: 'use-adminer' }, can('use-adminer'), async (req, res) => {
    const server = owned('servers', req); const d = driverFor(server.type);
    if (!d.query || !DB_TYPES[server.type].browse) throw httpError(422, 'Data browser is available for MySQL, MariaDB, PostgreSQL and SQLite');
    const sql = String(req.body.sql || '').trim();
    if (!sql) throw httpError(422, 'SQL is required');
    if (!req.body.allow_write && !readOnlySql(sql)) throw httpError(422, 'Read-only mode: enable "allow writes" to run modifying statements');
    audit(req, 'server.query', server.id, { database: req.body.database, sql: sql.slice(0, 500) });
    const t = Date.now();
    try { const r = await withServerConn(server, (conn, ctx) => d.query(conn, req.body.database, sql, ctx)); res.json({ ...r, rows: r.rows.slice(0, 1000), ms: Date.now() - t }); }
    catch (e) { throw httpError(422, e.message); }
  });
  s.post('/:id/preview', { summary: 'Preview the dump command (password masked)' }, async (req, res) => {
    const server = owned('servers', req);
    const d = driverFor(server.type);
    try { res.json({ command: await d.preview({ ...server, password: server.secret?.password, options: server.options || {} }, req.body.database || '<database>', req.body.options || {}) }); }
    catch (e) { res.json({ command: null, error: e.message }); }
  });

  // ---------------- SSH configs ----------------
  const sh = docRouter('/api/v1/database-server-ssh-configs', 'SSH configs', docs);
  const sshRow = (b, prev) => {
    const secret = { ...(prev?.secret || {}) };
    for (const k of ['password', 'private_key', 'passphrase']) if (b[k]) secret[k] = b[k];
    let public_key = prev?.public_key || null;
    if (b.generate_key) { const kp = generateKeyPair('vaultbase'); secret.private_key = kp.privateKey; delete secret.passphrase; public_key = kp.publicKey; }
    const row = { name: b.name ?? prev?.name ?? b.host, host: b.host ?? prev?.host, port: Number(b.port ?? prev?.port ?? 22), username: b.username ?? prev?.username,
      auth_type: b.auth_type ?? prev?.auth_type ?? 'password', compression: b.compression ?? prev?.compression ?? false, secret, public_key };
    if (!row.host || !row.username) throw httpError(422, 'Host and username are required');
    return row;
  };
  sh.get('/', { summary: 'List SSH configs' }, (req, res) => res.json(repo.all('ssh_configs', { org_id: req.org.id }, 'name ASC').map((x) => ({ ...serializeSsh(x), servers: repo.count('servers', { ssh_config_id: x.id }) }))));
  sh.post('/', { summary: 'Create an SSH config (generate_key=true creates an ed25519 keypair)', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const row = repo.insert('ssh_configs', { ...sshRow(req.body), org_id: req.org.id });
    audit(req, 'ssh.create', row.id);
    res.status(201).json({ ...serializeSsh(row), public_key: row.public_key, fingerprint: row.public_key ? fingerprint(row.public_key) : null });
  });
  sh.patch('/:id', { summary: 'Update an SSH config', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const prev = owned('ssh_configs', req);
    res.json(serializeSsh(repo.update('ssh_configs', prev.id, sshRow(req.body, prev))));
  });
  sh.delete('/:id', { summary: 'Delete an SSH config', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const x = owned('ssh_configs', req);
    if (repo.count('servers', { ssh_config_id: x.id })) throw httpError(409, 'SSH config is attached to servers');
    repo.del('ssh_configs', x.id); res.status(204).end();
  });
  sh.post('/:id/test', { summary: 'Test SSH connection' }, async (req, res) => {
    try { res.json({ ok: true, output: await testSsh(owned('ssh_configs', req)) }); } catch (e) { res.json({ ok: false, error: e.message }); }
  });

  // ---------------- volumes ----------------
  const v = docRouter('/api/v1/volumes', 'Volumes', docs);
  const volumeRow = (b, prev) => {
    const type = prev?.type || b.type; const def = VOLUME_TYPES[type];
    if (!def) throw httpError(422, 'Unknown volume type');
    const { config, secret } = splitFields(def.fields, { ...obj(b.config, 'config'), ...b }, prev?.secret || {}, prev?.config || null);
    validateRequired(def.fields, config, secret);
    if (prev && repo.count('snapshot_copies', { volume_id: prev.id })) {
      for (const fd of def.fields.filter((x) => x.location)) if ((prev.config?.[fd.key] ?? null) !== (config[fd.key] ?? null)) throw httpError(409, `"${fd.label}" cannot change once the volume holds backups`);
    }
    return { type, name: b.name ?? prev?.name, config, secret, storage_limit: b.storage_limit === undefined ? prev?.storage_limit ?? null : Number(b.storage_limit) || null };
  };
  const usage = (id) => q.get("SELECT COUNT(*) n, COALESCE(SUM(s.size),0) bytes FROM snapshot_copies c JOIN snapshots s ON s.id = c.snapshot_id WHERE c.volume_id = ? AND c.status = 'uploaded'", id);
  v.get('/', { summary: 'List volumes' }, (req, res) => res.json(repo.all('volumes', { org_id: req.org.id }, 'name ASC').map((x) => ({ ...serializeVolume(x), usage: usage(x.id) }))));
  v.get('/:id', { summary: 'Get a volume' }, (req, res) => { const x = owned('volumes', req); res.json({ ...serializeVolume(x), usage: usage(x.id) }); });
  v.post('/', { summary: 'Create a volume', ability: 'manage-volumes' }, can('manage-volumes'), (req, res) => {
    const row = volumeRow(req.body); if (!row.name) throw httpError(422, 'Name is required');
    const x = repo.insert('volumes', { ...row, org_id: req.org.id }); audit(req, 'volume.create', x.id);
    res.status(201).json(serializeVolume(x));
  });
  v.patch('/:id', { summary: 'Update a volume (location is immutable once used)', ability: 'manage-volumes' }, can('manage-volumes'), (req, res) => {
    const prev = owned('volumes', req); res.json(serializeVolume(repo.update('volumes', prev.id, volumeRow(req.body, prev))));
  });
  v.delete('/:id', { summary: 'Delete a volume', ability: 'manage-volumes' }, can('manage-volumes'), (req, res) => {
    const x = owned('volumes', req);
    if (repo.count('snapshot_copies', { volume_id: x.id })) throw httpError(409, 'Volume still holds backups: delete them first');
    if (repo.all('plans', { org_id: req.org.id }).some((p) => (p.volume_ids || []).includes(x.id) || (p.replica_volume_ids || []).includes(x.id))) throw httpError(409, 'Volume is used by a backup plan');
    repo.del('volumes', x.id); res.status(204).end();
  });
  const volTest = async (res, vol) => { try { res.json(await testVolume(vol)); } catch (e) { res.json({ ok: false, error: e.message }); } };
  v.post('/test', { summary: 'Test an unsaved volume configuration' }, can('manage-volumes'), async (req, res) => {
    const prev = req.body.id ? owned('volumes', req, req.body.id) : null;
    const b = { ...req.body }; const row = { ...volumeRow(b, null), secret: { ...(prev?.secret || {}), ...volumeRow(b, null).secret } };
    await volTest(res, row);
  });
  v.post('/:id/test', { summary: 'Test volume (write, read, delete)' }, (req, res) => volTest(res, owned('volumes', req)));

  // ---------------- backup plans ----------------
  const p = docRouter('/api/v1/backup-plans', 'Backup plans', docs);
  const planRow = (req, b, prev) => {
    const server = owned('servers', req, b.server_id ?? prev?.server_id);
    const def = DB_TYPES[server.type];
    const row = {
      server_id: server.id, name: b.name ?? prev?.name ?? `${server.name} backups`,
      databases: b.databases === undefined ? prev?.databases ?? [] : list(b.databases, 'databases'),
      volume_ids: b.volume_ids === undefined ? prev?.volume_ids ?? [] : list(b.volume_ids, 'volume_ids'),
      replica_volume_ids: b.replica_volume_ids === undefined ? prev?.replica_volume_ids ?? [] : list(b.replica_volume_ids, 'replica_volume_ids'),
      compression: b.compression ?? prev?.compression ?? getSettings(req.org.id).default_compression,
      encrypted: b.encrypted ?? prev?.encrypted ?? false, strategy: b.strategy ?? prev?.strategy ?? 'delta',
      schedules: b.schedules === undefined ? prev?.schedules ?? [] : objList(b.schedules, 'schedules'),
      retention: b.retention === undefined ? prev?.retention ?? { mode: 'gfs', daily: 7, weekly: 4, monthly: 12, snapshots_keep: 0 } : obj(b.retention, 'retention'),
      options: { ...(prev?.options || {}), ...obj(b.options, 'options') }, enabled: b.enabled ?? prev?.enabled ?? true,
      timeout_minutes: Number(b.timeout_minutes ?? prev?.timeout_minutes ?? 360),
    };
    if (!COMPRESSIONS[row.compression]) throw httpError(422, 'Unknown compression');
    if (!STRATEGIES[row.strategy]) throw httpError(422, 'Unknown strategy');
    if (row.strategy === 'native' && !def.native.length) throw httpError(422, `${def.label} has no native incremental mechanism: use the delta strategy`);
    if (!row.volume_ids.length) throw httpError(422, 'Select at least one volume');
    const local = row.volume_ids.map((id) => owned('volumes', req, id)).filter((x) => x.type === 'local');
    // An agent uploads straight from its own host, which cannot reach a folder on the Vaultbase host.
    if (server.agent_id && local.length) throw httpError(422, `"${server.name}" is reached through an agent, which cannot write to the local volume "${local[0].name}": use a remote volume (local volumes can still be replicas)`);
    row.replica_volume_ids = [...new Set(row.replica_volume_ids)].filter((id) => !row.volume_ids.includes(id));
    for (const id of row.replica_volume_ids) owned('volumes', req, id);
    const lvl = row.options.compression_level;
    if (lvl === '' || lvl === null || lvl === undefined) delete row.options.compression_level;
    else {
      const range = COMPRESSION_LEVELS[row.compression];
      if (!range) throw httpError(422, 'Compression level needs gzip or zstd');
      if (!Number.isInteger(Number(lvl)) || Number(lvl) < range.min || Number(lvl) > range.max) throw httpError(422, `${row.compression} level must be ${range.min}–${range.max}`);
      row.options.compression_level = Number(lvl);
    }
    if (!Array.isArray(row.databases) || !row.databases.length) throw httpError(422, 'Select at least one database');
    if (row.databases.some((x) => typeof x !== 'string' || !x)) throw httpError(422, 'Database names must be text');
    if ([...row.volume_ids, ...row.replica_volume_ids].some((x) => typeof x !== 'string')) throw httpError(422, 'Volume ids must be text');
    for (const sc of row.schedules) {
      if (!BACKUP_TYPES[sc.type]) throw httpError(422, 'Unknown backup type ' + sc.type);
      validateCron(sc.cron);
    }
    if (row.options.exclude_tables && !def.excludeTables) throw httpError(422, 'Table exclusion is only supported for MySQL, MariaDB and PostgreSQL');
    let only;
    try { only = normalizeIncludedTables(row.options.include_tables, row.databases); } catch (e) { throw httpError(422, e.message); }
    if (only) {
      if (!def.includeTables) throw httpError(422, 'Choosing tables is only supported for MySQL, MariaDB, PostgreSQL and SQL Server');
      if (row.strategy === 'native') throw httpError(422, 'Backing up only some tables needs the delta strategy: native engine logs always cover the whole database');
      row.options.include_tables = only;
    } else delete row.options.include_tables;
    return row;
  };
  const planOut = (x) => ({ ...x, schedules: (x.schedules || []).map((sc) => ({ ...sc, next: nextRuns(sc.cron, 1)[0] || null })) });
  p.get('/', { summary: 'List backup plans' }, (req, res) => {
    const where = { org_id: req.org.id, ...(req.query.server_id ? { server_id: String(req.query.server_id) } : {}) };
    res.json(repo.all('plans', where, 'name ASC').map(planOut));
  });
  p.get('/:id', { summary: 'Get a backup plan' }, (req, res) => res.json(planOut(owned('plans', req))));
  p.post('/', { summary: 'Create a backup plan (schedules per backup type, retention, volumes)', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const x = repo.insert('plans', { ...planRow(req, req.body), org_id: req.org.id });
    reloadSchedules(); audit(req, 'plan.create', x.id);
    res.status(201).json(planOut(x));
  });
  p.patch('/:id', { summary: 'Update a backup plan', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const prev = owned('plans', req);
    const x = repo.update('plans', prev.id, planRow(req, req.body, prev));
    reloadSchedules(); audit(req, 'plan.update', x.id);
    const added = (x.replica_volume_ids || []).filter((id) => !(prev.replica_volume_ids || []).includes(id));
    if (added.length && req.body.replicate_existing) {
      const ids = repo.query('snapshots', "SELECT id FROM snapshots WHERE plan_id = ? AND status = 'completed'", x.id).map((r) => r.id);
      if (enqueueReplicate(req.org.id, ids, added, `Copy ${ids.length} existing backup(s) of "${x.name}" to new replica volume(s)`)) events.emit('enqueue');
    }
    res.json(planOut(x));
  });
  p.delete('/:id', { summary: 'Delete a backup plan (backups are kept)', ability: 'manage-database-servers' }, can('manage-database-servers'), (req, res) => {
    const x = owned('plans', req); repo.del('plans', x.id); reloadSchedules(); res.status(204).end();
  });
  p.post('/:id/run', { summary: 'Run a backup now. Body: {type: full|incremental|differential|snapshot, databases?: []}', ability: 'run-backups' }, can('run-backups'), (req, res) => {
    const plan = owned('plans', req);
    const type = req.body.type || 'full';
    if (!BACKUP_TYPES[type]) throw httpError(422, 'Unknown backup type');
    const dbs = req.body.databases?.length ? req.body.databases.filter((d) => plan.databases.includes(d)) : plan.databases;
    const jobs = [];
    const seen = new Set();
    for (const d of dbs) {
      const j = enqueueBackup({ plan, database: d, backupType: type, trigger: req.isApi ? 'api' : 'manual', userId: req.user.id });
      if (seen.has(j.lock_key + j.payload.database)) { repo.del('jobs', j.id); repo.del('snapshots', j.snapshot_id); continue; }
      seen.add(j.lock_key + j.payload.database); jobs.push(j);
    }
    events.emit('enqueue');
    audit(req, 'backup.run', plan.id, { type, databases: dbs });
    res.status(202).json(jobs.map((j) => ({ id: j.id, title: j.title, status: j.status, snapshot_id: j.snapshot_id })));
  });
  p.get('/cron/next', { summary: 'Preview next runs of a cron expression' }, (req, res) => {
    try { validateCron(String(req.query.cron)); res.json(nextRuns(String(req.query.cron), 5)); } catch (e) { res.status(422).json({ error: e.message }); }
  });

  // ---------------- agents ----------------
  const a = docRouter('/api/v1/agents', 'Agents', docs);
  const agentOut = (x) => { const { token_hash, ...r } = x; return { ...r, online: !!x.last_seen_at && Date.parse(x.last_seen_at) > Date.now() - 90000, servers: repo.count('servers', { agent_id: x.id }) }; };
  a.get('/', { summary: 'List agents' }, (req, res) => res.json(repo.all('agents', { org_id: req.org.id }, 'name ASC').map(agentOut)));
  a.post('/', { summary: 'Create an agent (token is returned once)', ability: 'manage-agents' }, can('manage-agents'), (req, res) => {
    if (!req.body.name) throw httpError(422, 'Name is required');
    const token = 'vba_' + randomToken(32);
    const x = repo.insert('agents', { org_id: req.org.id, name: req.body.name, token_hash: sha256(token) });
    audit(req, 'agent.create', x.id);
    res.status(201).json({ ...agentOut(x), token });
  });
  a.post('/:id/rotate-token', { summary: 'Issue a new agent token', ability: 'manage-agents' }, can('manage-agents'), (req, res) => {
    const x = owned('agents', req); const token = 'vba_' + randomToken(32);
    repo.update('agents', x.id, { token_hash: sha256(token) }); res.json({ token });
  });
  a.patch('/:id', { summary: 'Rename an agent', ability: 'manage-agents' }, can('manage-agents'), (req, res) => res.json(agentOut(repo.update('agents', owned('agents', req).id, { name: req.body.name }))));
  a.delete('/:id', { summary: 'Delete an agent', ability: 'manage-agents' }, can('manage-agents'), (req, res) => { repo.del('agents', owned('agents', req).id); res.status(204).end(); });

  // ---------------- notification channels ----------------
  const n = docRouter('/api/v1/notification-channels', 'Notifications', docs);
  const chRow = (b, prev) => {
    const type = prev?.type || b.type; const def = NOTIFY_TYPES[type];
    if (!def) throw httpError(422, 'Unknown channel type');
    const { config, secret } = splitFields(def.fields, { ...obj(b.config, 'config'), ...b }, prev?.secret || {}, prev?.config || null);
    validateRequired(def.fields, config, secret);
    const evs = (b.events === undefined ? prev?.events ?? ['backup_failed', 'restore_failed', 'files_missing'] : list(b.events, 'events')).filter((e) => NOTIFY_EVENTS[e]);
    return { type, name: b.name ?? prev?.name ?? def.label, config, secret, events: evs, enabled: b.enabled ?? prev?.enabled ?? true };
  };
  n.get('/', { summary: 'List notification channels' }, (req, res) => res.json(repo.all('notification_channels', { org_id: req.org.id }, 'name ASC').map(serializeChannel)));
  n.post('/', { summary: 'Create a notification channel', ability: 'manage-notifications' }, can('manage-notifications'), (req, res) => res.status(201).json(serializeChannel(repo.insert('notification_channels', { ...chRow(req.body), org_id: req.org.id }))));
  n.patch('/:id', { summary: 'Update a notification channel', ability: 'manage-notifications' }, can('manage-notifications'), (req, res) => {
    const prev = owned('notification_channels', req); res.json(serializeChannel(repo.update('notification_channels', prev.id, chRow(req.body, prev))));
  });
  n.delete('/:id', { summary: 'Delete a notification channel', ability: 'manage-notifications' }, can('manage-notifications'), (req, res) => { repo.del('notification_channels', owned('notification_channels', req).id); res.status(204).end(); });
  n.post('/:id/test', { summary: 'Send a test notification', ability: 'manage-notifications' }, can('manage-notifications'), async (req, res) => {
    const c = owned('notification_channels', req);
    try {
      await sendTo(c, { event: 'backup_failed', title: 'Vaultbase test notification', body: 'If you can read this, the channel works.', fields: { Server: 'example', Database: 'example' }, error: 'This is a test, nothing failed.', action_url: req.protocol + '://' + req.get('host') });
      res.json({ ok: true });
    } catch (e) { res.json({ ok: false, error: e.message }); }
  });

  // ---------------- settings ----------------
  const st = docRouter('/api/v1/settings', 'Settings', docs);
  st.get('/', { summary: 'Get organisation settings (hooks, defaults)' }, (req, res) => res.json(getSettings(req.org.id)));
  st.put('/', { summary: 'Update organisation settings. Hook scripts run as shell commands on the worker or agent host, so only a super admin may change them', ability: 'manage-backup-settings' }, can('manage-backup-settings'), (req, res) => {
    const cur = getSettings(req.org.id);
    const hookChanged = HOOK_KEYS.some((k) => req.body[k] !== undefined && (req.body[k] ?? '') !== (cur[k] ?? ''));
    if (hookChanged && !req.user.is_super_admin) throw httpError(403, 'Only a super admin can change hook scripts: they run as shell commands on the server');
    for (const k of HOOK_KEYS) if (req.body[k] !== undefined && typeof req.body[k] !== 'string') throw httpError(422, `${k} must be text`);
    audit(req, 'settings.update', req.org.id, Object.keys(req.body));
    res.json(putSettings(req.org.id, req.body));
  });

  return [s.router, sh.router, v.router, p.router, a.router, n.router, st.router];
}
export { seal, storageFor };
