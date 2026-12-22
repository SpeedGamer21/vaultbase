import fs from 'node:fs';
import path from 'node:path';
import { repo, q, audit, now } from '../db.js';
import { can } from '../auth.js';
import { storageFor } from '../storage/index.js';
import { makeCtx } from '../drivers/index.js';
import { materializeToFile } from '../backup/engine.js';
import { requiredChain, dependentsOf, enqueueRestore, enqueueBackup, enqueueSystem, snapshotForPayload, events, immutableUntil } from '../jobs/service.js';
import { cleanRestoreOptions } from './recovery.js';
import { linearForecast, reconstructSeries } from '../forecast.js';
import { cancelJob } from '../jobs/queue.js';
import { reloadSchedules, validateCron, nextRuns, scheduleSummary } from '../jobs/scheduler.js';
import { docRouter, owned, httpError, page, list, text } from './util.js';

function snapshotFilters(req) {
  const w = ['s.org_id = ?'], p = [req.org.id];
  const add = (cond, val) => { w.push(cond); p.push(val); };
  if (req.query.server_id) add('s.server_id = ?', String(req.query.server_id));
  if (req.query.plan_id) add('s.plan_id = ?', String(req.query.plan_id));
  if (req.query.database) add('s.database_name = ?', String(req.query.database));
  if (req.query.backup_type) add('s.backup_type = ?', String(req.query.backup_type));
  if (req.query.status) add('s.status = ?', String(req.query.status));
  if (req.query.file_missing === '1') w.push('s.file_missing = 1');
  if (req.query.locked === '1') w.push('s.locked = 1');
  if (req.query.before) add('s.created_at < ?', String(req.query.before));
  if (req.query.after) add('s.created_at > ?', String(req.query.after));
  if (req.query.search) { w.push('(s.server_name LIKE ? OR s.database_name LIKE ? OR s.filename LIKE ?)'); const s = `%${req.query.search}%`; p.push(s, s, s); }
  return { where: w.join(' AND '), params: p };
}

function copiesOf(id) {
  return q.all('SELECT c.id, c.volume_id, c.path, c.status, c.error, c.verified_at, c.immutable_until, v.name AS volume_name, v.type AS volume_type FROM snapshot_copies c LEFT JOIN volumes v ON v.id = c.volume_id WHERE c.snapshot_id = ?', id);
}

export function forecastOf(org) {
  const total = q.all("SELECT day, bytes FROM usage_samples WHERE org_id = ? AND volume_id = '*' AND day > ? ORDER BY day", org, new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10));
  let series = total, estimated = false;
  if (total.length < 3) {
    series = reconstructSeries(q.all("SELECT created_at, size FROM snapshots WHERE org_id = ? AND status = 'completed'", org), 30);
    estimated = true;
  }
  const f = linearForecast(series);
  const volumes = repo.all('volumes', { org_id: org }, 'name ASC').map((v) => {
    const s = q.all('SELECT day, bytes FROM usage_samples WHERE org_id = ? AND volume_id = ? ORDER BY day', org, v.id);
    const used = q.get("SELECT COALESCE(SUM(s.size),0) b FROM snapshot_copies c JOIN snapshots s ON s.id = c.snapshot_id WHERE c.volume_id = ? AND c.status = 'uploaded'", v.id).b;
    const vf = linearForecast(s);
    return { id: v.id, name: v.name, type: v.type, used, limit: v.storage_limit || null, growth_per_day: vf ? Math.round(vf.slope_per_day) : null, days_to_full: vf && v.storage_limit ? vf.days_to(v.storage_limit) : null };
  });
  return { estimated, series, growth_per_day: f ? Math.round(f.slope_per_day) : null, projection: f ? f.projection : [], volumes };
}

export function backupRoutes(docs) {
  const s = docRouter('/api/v1/snapshots', 'Backups', docs);
  s.get('/', { summary: 'List backups (filters: server_id, plan_id, database, backup_type, status, file_missing, locked, search, page, per_page)' }, (req, res) => {
    const { where, params } = snapshotFilters(req);
    const pg = page(req);
    const total = q.get(`SELECT COUNT(*) n FROM snapshots s WHERE ${where}`, ...params).n;
    const rows = repo.query('snapshots', `SELECT s.* FROM snapshots s WHERE ${where} ORDER BY s.created_at DESC LIMIT ? OFFSET ?`, ...params, pg.limit, pg.offset);
    const deps = new Map(q.all(`SELECT parent_id id, COUNT(*) n FROM snapshots WHERE org_id = ? AND parent_id IS NOT NULL GROUP BY parent_id`, req.org.id).map((r) => [r.id, r.n]));
    res.json({ data: rows.map((r) => ({ ...r, copies: copiesOf(r.id), dependents: deps.get(r.id) || 0 })), total, page: pg.page, per_page: pg.per_page });
  });
  s.get('/:id', { summary: 'Get a backup with its restore chain, copies and dependents' }, (req, res) => {
    const snap = owned('snapshots', req);
    let chain = [], chainError = null;
    try { chain = snap.status === 'completed' ? requiredChain(snap).map((c) => ({ id: c.id, backup_type: c.backup_type, method: c.method, size: c.size, created_at: c.created_at, status: c.status, file_missing: c.file_missing })) : []; }
    catch (e) { chainError = e.message; }
    const dependents = dependentsOf([snap.id]).map((id) => repo.get('snapshots', id)).filter(Boolean).map((d) => ({ id: d.id, backup_type: d.backup_type, created_at: d.created_at }));
    res.json({ ...snap, copies: copiesOf(snap.id), chain, chain_error: chainError, dependents, restore_size: chain.reduce((a, c) => a + (c.size || 0), 0) });
  });
  s.post('/:id/lock', { summary: 'Lock/unlock a backup (locked backups are never deleted). Body {locked: bool}', ability: 'delete-snapshots' }, can('delete-snapshots'), (req, res) => {
    const snap = owned('snapshots', req);
    const locked = req.body.locked !== false;
    repo.update('snapshots', snap.id, { locked });
    if (locked && snap.status === 'completed') try { for (const c of requiredChain(snap)) repo.update('snapshots', c.id, { locked: true }); } catch { /* */ }
    audit(req, locked ? 'snapshot.lock' : 'snapshot.unlock', snap.id);
    res.json(repo.get('snapshots', snap.id));
  });
  const queueDelete = (req, ids, cascade) => {
    const all = new Set(ids);
    const deps = dependentsOf(ids);
    if (deps.length && !cascade) throw httpError(409, `${deps.length} other backup(s) depend on this selection (incremental/differential chain). Pass cascade=true to delete them as well.`);
    deps.forEach((d) => all.add(d));
    const rows = [...all].map((id) => repo.get('snapshots', id, { org_id: req.org.id })).filter(Boolean);
    const blocked = (r) => r.locked || ['running', 'pending'].includes(r.status) || !!immutableUntil(r.id);
    // A kept backup (locked, running, immutable) still needs every artifact below it in its chain.
    const kept = new Set();
    for (const r of rows.filter(blocked)) { try { requiredChain(r).forEach((x) => kept.add(x.id)); } catch { kept.add(r.id); } }
    const target = rows.filter((r) => !kept.has(r.id) && !blocked(r)).map((r) => r.id);
    const skipped = rows.length - target.length;
    target.forEach((id) => repo.update('snapshots', id, { status: 'deleting' }));
    const job = target.length ? enqueueSystem('delete_snapshots', req.org.id, { ids: target }, `Delete ${target.length} backup(s)`) : null;
    events.emit('enqueue');
    audit(req, 'snapshot.delete', null, { ids: target });
    return { queued: target.length, skipped, job_id: job?.id || null };
  };
  s.delete('/:id', { summary: 'Delete a backup (?cascade=true deletes dependents)', ability: 'delete-snapshots' }, can('delete-snapshots'), (req, res) => {
    const snap = owned('snapshots', req);
    res.status(202).json(queueDelete(req, [snap.id], req.query.cascade === 'true'));
  });
  s.post('/bulk-delete', { summary: 'Bulk delete. Body {ids?: [], filters?: {...}, cascade?: bool}', ability: 'delete-snapshots' }, can('delete-snapshots'), (req, res) => {
    let ids = list(req.body.ids, 'ids').filter((id) => typeof id === 'string');
    if (!ids.length && req.body.filters) {
      const fake = { ...req, query: req.body.filters };
      const { where, params } = snapshotFilters(fake);
      ids = q.all(`SELECT s.id FROM snapshots s WHERE ${where}`, ...params).map((r) => r.id);
    }
    if (!ids.length) throw httpError(422, 'Nothing selected');
    res.status(202).json(queueDelete(req, ids, !!req.body.cascade));
  });
  s.get('/:id/download', { summary: 'Download a backup. ?format=archive (stored file) | raw (decrypted, decompressed, chain reconstructed: ready for native tools)', ability: 'download-snapshots' }, can('download-snapshots'), async (req, res) => {
    const snap = owned('snapshots', req);
    if (snap.status !== 'completed') throw httpError(422, 'Backup is not completed');
    audit(req, 'snapshot.download', snap.id, { format: req.query.format || 'archive' });
    if (req.query.format === 'raw') {
      const ctx = makeCtx({ log: () => {} });
      try {
        const file = await materializeToFile(requiredChain(snap).map(snapshotForPayload), ctx);
        const fullExt = snap.method === 'delta' ? path.extname(path.basename(requiredChain(snap)[0].filename).replace(/(\.gz|\.zst)?(\.enc)?$/, '')) : '';
        const base = path.basename(snap.filename).replace(/(\.gz|\.zst)?(\.enc)?$/, '').replace(/\.vbkd$/, fullExt || '.raw');
        res.setHeader('Content-Disposition', `attachment; filename="${base}"`);
        res.setHeader('Content-Length', fs.statSync(file).size);
        await new Promise((resolve, reject) => fs.createReadStream(file).on('error', reject).pipe(res).on('finish', resolve).on('error', reject));
      } finally { ctx.cleanup(); }
      return;
    }
    const copy = copiesOf(snap.id).find((c) => c.status === 'uploaded' && c.volume_id);
    if (!copy) throw httpError(404, 'No available copy');
    const st = storageFor(repo.get('volumes', copy.volume_id));
    const stream = await st.getStream(copy.path);
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(copy.path)}"`);
    if (snap.size) res.setHeader('Content-Length', snap.size);
    res.setHeader('Content-Type', 'application/octet-stream');
    stream.on('error', (e) => res.destroy(e)).pipe(res).on('finish', () => st.close?.());
  });
  s.post('/:id/restore', { summary: 'Restore. Body {target_server_id, target_database, options:{drop, parallel, owner_user, target_data_dir, full_instance, tables, rename_suffix, mask}}', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const snap = owned('snapshots', req);
    const target = owned('servers', req, req.body.target_server_id || snap.server_id);
    const tdb = text(req.body.target_database, 'target_database') || snap.database_name;
    const job = enqueueRestore({ snapshot: snap, targetServer: target, targetDatabase: tdb, options: cleanRestoreOptions(target.type, req.body.options || {}), userId: req.user.id, orgId: req.org.id });
    events.emit('enqueue');
    audit(req, 'restore.start', snap.id, { target: target.id, database: tdb });
    res.status(202).json(job);
  });

  // ---------------- jobs ----------------
  const j = docRouter('/api/v1/jobs', 'Jobs', docs);
  j.get('/', { summary: 'List jobs (filters: kind, status, server_id)' }, (req, res) => {
    const w = ['org_id = ?'], p = [req.org.id];
    for (const k of ['kind', 'status', 'server_id']) if (req.query[k]) { w.push(`${k} = ?`); p.push(String(req.query[k])); }
    const pg = page(req);
    const total = q.get(`SELECT COUNT(*) n FROM jobs WHERE ${w.join(' AND ')}`, ...p).n;
    const rows = repo.query('jobs', `SELECT * FROM jobs WHERE ${w.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...p, pg.limit, pg.offset);
    res.json({ data: rows.map(({ payload, ...r }) => ({ ...r, database: payload?.database || payload?.target_database, backup_type: payload?.backup_type })), total, page: pg.page, per_page: pg.per_page });
  });
  j.get('/:id', { summary: 'Get a job' }, (req, res) => {
    const job = owned('jobs', req);
    const { payload, ...rest } = job;
    res.json({ ...rest, database: payload?.database || payload?.target_database, backup_type: payload?.backup_type, snapshot: job.snapshot_id ? repo.get('snapshots', job.snapshot_id) : null });
  });
  j.get('/:id/logs', { summary: 'Get job logs (?after=<log id>)' }, (req, res) => {
    const job = owned('jobs', req);
    res.json(q.all('SELECT * FROM job_logs WHERE job_id = ? AND id > ? ORDER BY id LIMIT 5000', job.id, Number(req.query.after) || 0));
  });
  j.get('/:id/stream', { summary: 'Server-sent events: live logs and status' }, (req, res) => {
    const job = owned('jobs', req);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    for (const l of q.all('SELECT * FROM job_logs WHERE job_id = ? AND id > ? ORDER BY id', job.id, Number(req.query.after) || 0)) send('log', l);
    send('status', { status: job.status });
    const onLog = (l) => send('log', l);
    const onJob = (e) => { if (e.id === job.id) send('status', { status: e.status }); };
    events.on('log:' + job.id, onLog); events.on('job', onJob);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); events.off('log:' + job.id, onLog); events.off('job', onJob); });
  });
  j.post('/:id/cancel', { summary: 'Cancel a queued or running job' }, (req, res) => {
    const job = owned('jobs', req);
    const need = job.kind === 'restore' ? 'operate-restores' : 'run-backups';
    if (!req.abilities.includes(need)) throw httpError(403, 'Missing permission: ' + need);
    if (!cancelJob(job)) throw httpError(409, 'Job already finished');
    audit(req, 'job.cancel', job.id);
    res.json({ ok: true });
  });
  j.post('/:id/retry', { summary: 'Retry a failed backup job', ability: 'run-backups' }, can('run-backups'), (req, res) => {
    const job = owned('jobs', req);
    if (job.kind !== 'backup' || !['failed', 'cancelled'].includes(job.status)) throw httpError(409, 'Only failed backup jobs can be retried');
    const plan = owned('plans', req, job.payload.plan_id);
    const nj = enqueueBackup({ plan, database: job.payload.database, backupType: job.payload.backup_type, trigger: 'retry', userId: req.user.id });
    events.emit('enqueue');
    res.status(202).json(nj);
  });

  // ---------------- scheduled restores ----------------
  const r = docRouter('/api/v1/scheduled-restores', 'Scheduled restores', docs);
  const srRow = (req, b, prev) => {
    const src = owned('servers', req, b.source_server_id ?? prev?.source_server_id);
    const tgt = owned('servers', req, b.target_server_id ?? prev?.target_server_id);
    const fam = (t) => (t === 'mariadb' ? 'mysql' : t === 'valkey' ? 'redis' : t);
    if (fam(src.type) !== fam(tgt.type)) throw httpError(422, 'Source and target must be the same database type');
    const row = { name: b.name ?? prev?.name, source_server_id: src.id, source_database: b.source_database ?? prev?.source_database, target_server_id: tgt.id,
      target_database: b.target_database ?? prev?.target_database, cron: b.cron ?? prev?.cron, options: cleanRestoreOptions(tgt.type, b.options ?? prev?.options ?? { drop: true }), enabled: b.enabled ?? prev?.enabled ?? true };
    if (!row.name || !row.source_database || !row.target_database || !row.cron) throw httpError(422, 'name, source_database, target_database and cron are required');
    if (src.id === tgt.id && row.source_database === row.target_database) throw httpError(422, 'Target must differ from the source');
    validateCron(row.cron);
    return row;
  };
  r.get('/', { summary: 'List scheduled restores' }, (req, res) => res.json(repo.all('scheduled_restores', { org_id: req.org.id }, 'name ASC').map((x) => ({ ...x, next: nextRuns(x.cron, 1)[0] || null }))));
  r.post('/', { summary: 'Create a scheduled restore', ability: 'operate-restores' }, can('operate-restores'), (req, res) => { const x = repo.insert('scheduled_restores', { ...srRow(req, req.body), org_id: req.org.id }); reloadSchedules(); res.status(201).json(x); });
  r.patch('/:id', { summary: 'Update a scheduled restore', ability: 'operate-restores' }, can('operate-restores'), (req, res) => { const prev = owned('scheduled_restores', req); const x = repo.update('scheduled_restores', prev.id, srRow(req, req.body, prev)); reloadSchedules(); res.json(x); });
  r.delete('/:id', { summary: 'Delete a scheduled restore', ability: 'operate-restores' }, can('operate-restores'), (req, res) => { repo.del('scheduled_restores', owned('scheduled_restores', req).id); reloadSchedules(); res.status(204).end(); });
  r.post('/:id/run', { summary: 'Run a scheduled restore now', ability: 'operate-restores' }, can('operate-restores'), (req, res) => {
    const sr = owned('scheduled_restores', req);
    const snap = repo.query('snapshots', "SELECT * FROM snapshots WHERE server_id = ? AND database_name = ? AND status = 'completed' ORDER BY created_at DESC LIMIT 1", sr.source_server_id, sr.source_database)[0];
    if (!snap) throw httpError(422, 'No completed backup of the source database');
    const job = enqueueRestore({ snapshot: snap, targetServer: owned('servers', req, sr.target_server_id), targetDatabase: sr.target_database, options: sr.options || {}, userId: req.user.id, orgId: req.org.id });
    repo.update('scheduled_restores', sr.id, { last_run_at: now() });
    events.emit('enqueue'); res.status(202).json(job);
  });

  // ---------------- dashboard & maintenance ----------------
  const d = docRouter('/api/v1', 'Dashboard', docs);
  d.get('/dashboard', { summary: 'Dashboard statistics' }, (req, res) => {
    const org = req.org.id;
    const since = new Date(Date.now() - 86400000).toISOString();
    const since30 = new Date(Date.now() - 30 * 86400000).toISOString();
    const planIds = new Set(repo.all('plans', { org_id: org }).map((p) => p.id));
    res.json({
      servers: repo.count('servers', { org_id: org }), plans: planIds.size, volumes: repo.count('volumes', { org_id: org }),
      totals: q.get("SELECT COUNT(*) n, COALESCE(SUM(size),0) bytes, COALESCE(SUM(raw_size),0) raw FROM snapshots WHERE org_id = ? AND status = 'completed'", org),
      last24h: q.get("SELECT SUM(status='completed') completed, SUM(status='failed') failed, SUM(status IN ('running','pending')) running FROM snapshots WHERE org_id = ? AND created_at > ?", org, since),
      by_type: q.all("SELECT backup_type, COUNT(*) n, COALESCE(SUM(size),0) bytes, COALESCE(SUM(raw_size),0) raw FROM snapshots WHERE org_id = ? AND status = 'completed' GROUP BY backup_type", org),
      daily: q.all("SELECT substr(created_at,1,10) day, SUM(status='completed') completed, SUM(status='failed') failed, COALESCE(SUM(CASE WHEN status='completed' THEN size END),0) bytes FROM snapshots WHERE org_id = ? AND created_at > ? GROUP BY day ORDER BY day", org, since30),
      missing: repo.count('snapshots', { org_id: org, file_missing: 1 }),
      agents: q.get('SELECT COUNT(*) n, SUM(last_seen_at > ?) online FROM agents WHERE org_id = ?', new Date(Date.now() - 90000).toISOString(), org),
      recent_jobs: q.all("SELECT id, kind, status, title, error, created_at, finished_at FROM jobs WHERE org_id = ? AND kind IN ('backup','restore') ORDER BY created_at DESC LIMIT 10", org),
      forecast: forecastOf(org),
      drills: q.get("SELECT COUNT(*) n, SUM(last_status = 'passed') passed, SUM(last_status = 'failed') failed, MAX(last_run_at) last FROM drills WHERE org_id = ?", org),
      upcoming: scheduleSummary().filter((x) => planIds.has(x.name.split(':')[1])).sort((a, b) => (a.next || '').localeCompare(b.next || '')).slice(0, 8)
        .map((x) => { const [, id, type] = x.name.split(':'); return { plan_id: id, plan: repo.get('plans', id)?.name, type, next: x.next }; }),
    });
  });
  d.get('/storage-forecast', { summary: 'Storage growth: daily usage, 30-day projection and days until each volume is full' }, (req, res) => res.json(forecastOf(req.org.id)));
  d.post('/verify-files', { summary: 'Verify that backup files still exist on their volumes', ability: 'run-backups' }, can('run-backups'), (req, res) => {
    const job = enqueueSystem('verify_files', req.org.id, {}, 'Verify backup files'); events.emit('enqueue'); res.status(202).json(job);
  });
  d.post('/retention/run', { summary: 'Apply retention policies now', ability: 'delete-snapshots' }, can('delete-snapshots'), (req, res) => {
    const job = enqueueSystem('retention', req.org.id, {}, 'Apply retention policies'); events.emit('enqueue'); res.status(202).json(job);
  });
  return [s.router, j.router, r.router, d.router];
}
export { validateCron };
