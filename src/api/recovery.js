// Restore drills, point-in-time recovery and copies to more volumes.
import { repo, q, audit } from '../db.js';
import { can } from '../auth.js';
import { DB_TYPES, MASK_METHODS, CHECK_KINDS } from '../schemas.js';
import { CHECK_OPS } from '../backup/filters.js';
import { parseList } from '../drivers/common.js';
import {
  enqueueDrill, enqueuePitrRestore, enqueueBackup, enqueueReplicate, pitrWindows, resolvePitr, drillRestorePoint, events,
} from '../jobs/service.js';
import { reloadSchedules, validateCron, nextRuns } from '../jobs/scheduler.js';
import { docRouter, owned, httpError, list, obj, objList, text } from './util.js';

const fam = (t) => (t === 'mariadb' ? 'mysql' : t === 'valkey' ? 'redis' : t);

/** Validate and normalise restore options (selective restore, masking) for a target engine. */
export function cleanRestoreOptions(type, input = {}) {
  const def = DB_TYPES[type] || {};
  const o = obj(input, 'options');
  const out = { ...o };
  if (o.tables !== undefined && o.tables !== null && typeof o.tables !== 'string' && !Array.isArray(o.tables)) throw httpError(422, 'tables must be a list of names');
  const tables = parseList(o.tables);
  if (tables.length) {
    if (!def.selective) throw httpError(422, `${def.label || type} backups can only be restored whole`);
    out.tables = tables;
    if (o.rename_suffix) {
      if (typeof o.rename_suffix !== 'string') throw httpError(422, 'The rename suffix must be text');
      if (!/^[A-Za-z0-9_]{1,30}$/.test(o.rename_suffix)) throw httpError(422, 'The rename suffix may only use letters, digits and _ (max 30)');
      if (def.selective === 'keys') throw httpError(422, 'Redis/Valkey keys cannot be renamed on restore');
    } else delete out.rename_suffix;
    out.drop = false;
  } else { delete out.tables; delete out.rename_suffix; }
  const mask = objList(o.mask, 'mask');
  if (mask.length) {
    if (!def.mask) throw httpError(422, `Masking is not available for ${def.label || type}`);
    out.mask = mask.map((r) => {
      const rule = { table: (text(r.table, 'Masking table', 128) || '').trim(), column: (text(r.column, 'Masking column', 128) || '').trim(), method: r.method, ...(r.method === 'fixed' ? { value: text(r.value, 'Masking value', 4000) ?? '' } : {}) };
      if (!rule.table || !rule.column || rule.table.length > 128 || rule.column.length > 128) throw httpError(422, 'Each masking rule needs a table and a column');
      if (typeof rule.method !== 'string' || !Object.hasOwn(MASK_METHODS, rule.method)) throw httpError(422, `Unknown masking method ${r.method}`);
      return rule;
    });
  } else delete out.mask;
  return out;
}

function cleanChecks(type, checks = []) {
  const def = DB_TYPES[type] || {};
  return objList(checks, 'checks').map((c) => {
    if (typeof c.kind !== 'string' || !Object.hasOwn(CHECK_KINDS, c.kind)) throw httpError(422, `Unknown check ${c.kind}`);
    if (c.kind === 'min_tables' && def.tables === false) throw httpError(422, `${def.label} has no tables: use a query check such as DBSIZE`);
    if (c.kind === 'query') {
      if (!def.check) throw httpError(422, `${def.label} has no query checks: use table and age checks`);
      if (!(text(c.sql, 'The check query', 4000) || '').trim()) throw httpError(422, 'Query checks need a query');
      if (c.op && !CHECK_OPS.includes(c.op)) throw httpError(422, `Unknown comparison ${c.op}`);
      return { kind: 'query', name: c.name ? text(c.name, 'The check name', 120) : undefined, sql: String(c.sql), op: c.op || 'nonempty', value: text(c.value, 'The check value') ?? '' };
    }
    if (typeof c.value === 'object' || c.value === '' || !Number.isFinite(Number(c.value)) || Number(c.value) < 0) throw httpError(422, `${CHECK_KINDS[c.kind]}: N must be a number`);
    return { kind: c.kind, value: Number(c.value) };
  });
}

export function recoveryRoutes(docs) {
  // ---------------- restore drills ----------------
  const d = docRouter('/api/v1/drills', 'Restore drills', docs);
  const drillRow = (req, b, prev) => {
    const opts = obj(b.options ?? prev?.options, 'options');
    const src = owned('servers', req, b.source_server_id ?? prev?.source_server_id);
    const tgt = owned('servers', req, b.target_server_id ?? prev?.target_server_id);
    if (fam(src.type) !== fam(tgt.type)) throw httpError(422, 'Source and target must be the same database type');
    const row = {
      name: text(b.name, 'name', 200) ?? prev?.name, source_server_id: src.id, source_database: text(b.source_database, 'source_database') ?? prev?.source_database,
      target_server_id: tgt.id, target_database: text(b.target_database, 'target_database') ?? prev?.target_database,
      cron: (text(b.cron, 'cron', 200) ?? prev?.cron ?? '') || null, enabled: !!(b.enabled ?? prev?.enabled ?? true),
      checks: cleanChecks(tgt.type, b.checks ?? prev?.checks ?? []),
      options: { drop_after: opts.drop_after !== false, ...cleanRestoreOptions(tgt.type, { mask: opts.mask }) },
    };
    delete row.options.drop;
    if (!row.name || !row.source_database || !row.target_database) throw httpError(422, 'name, source_database and target_database are required');
    if (src.id === tgt.id && row.source_database === row.target_database) throw httpError(422, 'The drill target must differ from the source: it is overwritten and dropped');
    if (row.cron) validateCron(row.cron);
    return row;
  };
  const drillOut = (x, names) => ({ ...x, next: x.cron && x.enabled ? nextRuns(x.cron, 1)[0] || null : null, source_server_name: names?.[x.source_server_id], target_server_name: names?.[x.target_server_id] });
  d.get('/', { summary: 'List restore drills with their last result' }, (req, res) => {
    const names = Object.fromEntries(repo.all('servers', { org_id: req.org.id }).map((s) => [s.id, s.name]));
    res.json(repo.all('drills', { org_id: req.org.id }, 'name ASC').map((x) => drillOut(x, names)));
  });
  d.get('/:id', { summary: 'Get a restore drill' }, (req, res) => res.json(drillOut(owned('drills', req))));
  d.post('/', { summary: 'Create a restore drill. Body {name, source_server_id, source_database, target_server_id, target_database, cron, checks:[{kind, value, sql, op}], options:{drop_after, mask}}', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const x = repo.insert('drills', { ...drillRow(req, req.body), org_id: req.org.id });
    reloadSchedules(); audit(req, 'drill.create', x.id);
    res.status(201).json(drillOut(x));
  });
  d.patch('/:id', { summary: 'Update a restore drill', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const prev = owned('drills', req);
    const x = repo.update('drills', prev.id, drillRow(req, req.body, prev));
    reloadSchedules(); audit(req, 'drill.update', x.id);
    res.json(drillOut(x));
  });
  d.delete('/:id', { summary: 'Delete a restore drill', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    repo.del('drills', owned('drills', req).id); reloadSchedules(); res.status(204).end();
  });
  d.post('/:id/run', { summary: 'Run a restore drill now', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const drill = owned('drills', req);
    if (!drillRestorePoint(drill)) throw httpError(422, 'No completed backup of the source database can be restored into the drill target yet');
    const job = enqueueDrill(drill, { userId: req.user.id });
    events.emit('enqueue'); audit(req, 'drill.run', drill.id);
    res.status(202).json(job);
  });

  // ---------------- point-in-time recovery ----------------
  const p = docRouter('/api/v1/pitr', 'Point-in-time recovery', docs);
  p.get('/', { summary: 'Recoverable time ranges of a database. Query: server_id, database' }, (req, res) => {
    const server = owned('servers', req, req.query.server_id);
    const database = typeof req.query.database === 'string' ? req.query.database : '';
    if (!database) throw httpError(422, 'database is required');
    const windows = pitrWindows(req.org.id, server.id, database);
    const points = q.all("SELECT id, backup_type, method, created_at FROM snapshots WHERE org_id = ? AND server_id = ? AND database_name = ? AND status = 'completed' AND file_missing = 0 ORDER BY created_at", req.org.id, server.id, database);
    const nativePlan = repo.all('plans', { org_id: req.org.id, server_id: server.id }).find((x) => x.strategy === 'native' && x.databases?.includes(database));
    res.json({
      engine: DB_TYPES[server.type]?.pitr || false, windows: windows.map((w) => ({ ...w, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() })),
      restore_points: points, native_plan_id: nativePlan?.id || null,
    });
  });
  p.get('/resolve', { summary: 'Preview what a point-in-time restore would use. Query: server_id, database, time (ISO)' }, (req, res) => {
    const server = owned('servers', req, req.query.server_id);
    const t = typeof req.query.time === 'string' ? Date.parse(req.query.time) : NaN;
    if (!Number.isFinite(t)) throw httpError(422, 'time must be an ISO date');
    const r = resolvePitr(req.org.id, server.id, typeof req.query.database === 'string' ? req.query.database : '', t);
    res.json(r ? { mode: r.mode, stop_at: r.stop_at ? new Date(r.stop_at).toISOString() : null, snapshot: { id: r.snapshot.id, backup_type: r.snapshot.backup_type, created_at: r.snapshot.created_at } } : null);
  });
  p.post('/restore', { summary: 'Restore a database as it was at a moment. Body {server_id, database, time, target_server_id, target_database, capture_latest, options}', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const b = req.body;
    const source = owned('servers', req, b.server_id);
    const target = owned('servers', req, b.target_server_id || source.id);
    const database = text(b.database, 'database');
    if (!database) throw httpError(422, 'database is required');
    const targetDatabase = text(b.target_database, 'target_database') || database;
    const t = typeof b.time === 'string' ? Date.parse(b.time) : NaN;
    if (!Number.isFinite(t)) throw httpError(422, 'time must be an ISO date');
    if (t > Date.now() + 60000) throw httpError(422, 'That time is in the future');
    // Refuse a wrong target before capture_latest queues a backup that nothing would use.
    if (fam(source.type) !== fam(target.type)) throw httpError(422, `Cannot restore a ${source.type} backup into a ${target.type} server`);
    const options = cleanRestoreOptions(target.type, b.options);
    let waitFor = null;
    const windows = pitrWindows(req.org.id, source.id, database);
    const newest = Math.max(0, ...windows.map((w) => w.to));
    if (b.capture_latest && t > newest) {
      const planId = windows.sort((x, y) => y.to - x.to)[0]?.plan_id
        || repo.all('plans', { org_id: req.org.id, server_id: source.id }).find((x) => x.strategy === 'native' && x.databases?.includes(database))?.id;
      const plan = planId ? repo.get('plans', planId) : null;
      if (!plan) throw httpError(422, 'No native backup plan covers this database: cannot capture the latest changes first');
      const bj = enqueueBackup({ plan, database, backupType: 'incremental', trigger: 'pitr', userId: req.user.id });
      waitFor = bj.id;
    }
    const job = enqueuePitrRestore({ orgId: req.org.id, sourceServer: source, database, targetMs: t, targetServer: target, targetDatabase, options, userId: req.user.id, waitFor });
    events.emit('enqueue'); audit(req, 'restore.pitr', source.id, { database, time: new Date(t).toISOString(), target: target.id });
    res.status(202).json({ ...job, waits_for: waitFor });
  });

  // ---------------- copies ----------------
  const c = docRouter('/api/v1/snapshots-copy', 'Backups', docs);
  c.post('/', { summary: 'Copy backups to another volume. Body {ids: [], volume_id}', ability: 'run-backups' }, can('run-backups'), (req, res) => {
    const vol = owned('volumes', req, req.body.volume_id);
    const ids = list(req.body.ids, 'ids').filter((id) => typeof id === 'string' && repo.get('snapshots', id, { org_id: req.org.id })?.status === 'completed');
    if (!ids.length) throw httpError(422, 'Select completed backups');
    // A copy is useless without the rest of its chain: include every artifact the selection depends on.
    const all = new Set();
    for (const id of ids) {
      let cur = repo.get('snapshots', id); const guard = new Set();
      while (cur && !guard.has(cur.id)) { guard.add(cur.id); all.add(cur.id); const next = cur.backup_type === 'differential' ? cur.base_id : cur.backup_type === 'incremental' ? cur.parent_id : null; cur = next ? repo.get('snapshots', next) : null; }
    }
    const job = enqueueReplicate(req.org.id, [...all], [vol.id], `Copy ${all.size} backup(s) to "${vol.name}"`);
    events.emit('enqueue'); audit(req, 'snapshot.copy', vol.id, { ids: [...all] });
    res.status(202).json(job);
  });

  return [d.router, p.router, c.router];
}
