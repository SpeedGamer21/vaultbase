import { config } from '../config.js';
import { repo, q, now, tx, getSettings } from '../db.js';
import { ulid } from '../crypto.js';
import { driverFor } from '../drivers/index.js';
import { stopsInside, restorableElsewhere } from './pitr-rules.js';
import { storageFor } from '../storage/index.js';
import { notify } from '../notify.js';
import { DB_TYPES } from '../schemas.js';

import { EventEmitter } from 'node:events';

export const events = new EventEmitter();
events.setMaxListeners(0);

// ---------- logging ----------
export function jobLog(jobId, level, message) {
  const row = { job_id: jobId, level, message: String(message).slice(0, 8000), created_at: now() };
  const r = q.run('INSERT INTO job_logs (job_id, level, message, created_at) VALUES (?, ?, ?, ?)', row.job_id, row.level, row.message, row.created_at);
  events.emit('log:' + jobId, { id: Number(r.lastInsertRowid), ...row });
}

function safe(s) { return String(s).replace(/[^\w.@-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'x'; }
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// ---------- chains ----------
export const chainKey = (planId, database, strategy, backupType) =>
  backupType === 'snapshot' ? `${planId}|${database}|snapshot` : `${planId}|${database}|${strategy}`;

/** Ordered artifacts (base → snap) needed to restore `snap`. */
export function requiredChain(snap) {
  const out = [];
  let cur = snap; const guard = new Set();
  while (cur) {
    if (guard.has(cur.id)) throw new Error('Cycle in backup chain');
    guard.add(cur.id); out.unshift(cur);
    if (cur.backup_type === 'full' || cur.backup_type === 'snapshot') break;
    const nextId = cur.backup_type === 'differential' ? cur.base_id : cur.parent_id;
    cur = nextId ? repo.get('snapshots', nextId) : null;
    if (!cur) throw new Error(`Backup chain of ${snap.id} is broken (missing parent)`);
  }
  if (out[0].backup_type !== 'full' && out[0].backup_type !== 'snapshot') throw new Error('Chain has no full base');
  return out;
}

function latest(chain_key, types, extra = '') {
  return repo.query('snapshots', `SELECT * FROM snapshots WHERE chain_key = ? AND status = 'completed' AND backup_type IN (${types.map(() => '?').join(',')}) ${extra} ORDER BY created_at DESC LIMIT 1`, chain_key, ...types)[0] || null;
}

/** Decide parent/base for a new backup. May promote incremental/differential to full. */
export function resolveChain(ck, backupType) {
  if (backupType === 'full' || backupType === 'snapshot') return { backupType, parent: null, base: null };
  const barrier = q.get('SELECT at FROM chain_barriers WHERE chain_key = ?', ck)?.at;
  const base = latest(ck, ['full'], barrier ? `AND created_at > '${barrier.replace(/'/g, '')}'` : '');
  if (!base) return { backupType: 'full', promoted: true, reason: barrier ? 'restored' : 'no-full', parent: null, base: null };
  if (backupType === 'differential') return { backupType, parent: base, base };
  const parent = repo.query('snapshots', `SELECT * FROM snapshots WHERE chain_key = ? AND status = 'completed' AND (id = ? OR base_id = ?) ORDER BY created_at DESC LIMIT 1`, ck, base.id, base.id)[0] || base;
  return { backupType, parent, base };
}

function volumeWithSecrets(id) { return repo.get('volumes', id); }
function sshOf(server) { return server.ssh_config_id ? repo.get('ssh_configs', server.ssh_config_id) : null; }

export function snapshotForPayload(s) {
  const copies = repo.all('snapshot_copies', { snapshot_id: s.id }, 'created_at ASC').map((c) => ({ ...c, volume: c.volume_id ? volumeWithSecrets(c.volume_id) : null }));
  return { id: s.id, filename: s.filename, size: s.size, compression: s.compression, encrypted: s.encrypted, checksum: s.checksum, meta: s.meta, method: s.method, backup_type: s.backup_type, copies };
}

// ---------- enqueue ----------
export function enqueueBackup({ plan, database, backupType = 'full', trigger = 'manual', userId = null }) {
  const server = repo.get('servers', plan.server_id);
  if (!server) throw new Error('Server not found');
  const driver = driverFor(server.type);
  if (plan.strategy === 'native' && driver.native?.scope === 'cluster' && backupType !== 'snapshot') database = '@cluster';
  const type = backupType;
  const ck = chainKey(plan.id, database, plan.strategy, type);
  return tx(() => {
    const snapId = ulid(), jobId = ulid();
    repo.insert('snapshots', {
      id: snapId, org_id: plan.org_id, plan_id: plan.id, server_id: server.id, server_name: server.name, database_name: database,
      db_type: server.type, backup_type: type, chain_key: ck, compression: plan.compression, encrypted: !!plan.encrypted,
      status: 'pending', trigger, job_id: jobId,
    });
    repo.insert('jobs', {
      id: jobId, org_id: plan.org_id, kind: 'backup', status: 'queued', title: `${DB_TYPES[server.type]?.label || server.type} ${type} backup: ${server.name} / ${database}`,
      lock_key: ck.replace(/\|snapshot$/, '|' + plan.strategy), snapshot_id: snapId, server_id: server.id, agent_id: server.agent_id || null,
      payload: { plan_id: plan.id, database, backup_type: type, trigger }, created_by: userId,
    });
    return repo.get('jobs', jobId);
  });
}

export function enqueueRestore({ snapshot, targetServer, targetDatabase, options = {}, userId = null, orgId }) {
  if (snapshot.status !== 'completed') throw Object.assign(new Error('Only completed backups can be restored'), { status: 422 });
  const srcFamily = (t) => (t === 'mariadb' ? 'mysql' : t === 'valkey' ? 'redis' : t);
  if (srcFamily(snapshot.db_type) !== srcFamily(targetServer.type)) throw Object.assign(new Error(`Cannot restore a ${snapshot.db_type} backup into a ${targetServer.type} server`), { status: 422 });
  requiredChain(snapshot); // validates chain integrity early
  return repo.insert('jobs', {
    org_id: orgId, kind: 'restore', status: 'queued', title: `Restore ${snapshot.backup_type} ${snapshot.database_name} → ${targetServer.name} / ${targetDatabase}`,
    lock_key: `restore|${targetServer.id}|${targetDatabase}`, snapshot_id: snapshot.id, server_id: targetServer.id, agent_id: targetServer.agent_id || null,
    payload: { snapshot_id: snapshot.id, target_server_id: targetServer.id, target_database: targetDatabase, options }, created_by: userId,
  });
}

export function enqueueSystem(kind, orgId, payload = {}, title) {
  return repo.insert('jobs', { org_id: orgId, kind, status: 'queued', title: title || kind, lock_key: `${kind}|${orgId}`, payload });
}

// ---------- payload builders (run at execution/claim time) ----------
export function buildBackupPayload(job, forAgent = false) {
  const { plan_id, database } = job.payload;
  const plan = repo.get('plans', plan_id);
  if (!plan) throw new Error('Backup plan was deleted');
  const server = repo.get('servers', plan.server_id);
  const snap = repo.get('snapshots', job.snapshot_id);
  const r = resolveChain(snap.chain_key, snap.backup_type);
  const patch = { backup_type: r.backupType, parent_id: r.parent?.id || null, base_id: r.base?.id || null };
  if (r.promoted) jobLog(job.id, 'warn', r.reason === 'restored'
    ? `The database was restored since the last full backup, so its log chain starts over: running a full backup instead of ${snap.backup_type}`
    : `No completed full backup in this chain yet: running a full backup instead of ${snap.backup_type}`);
  repo.update('snapshots', snap.id, { ...patch, status: 'running' });
  const settings = getSettings(plan.org_id);
  const volumes = (plan.volume_ids || []).map(volumeWithSecrets).filter(Boolean);
  if (!volumes.length) throw new Error('The backup plan has no volume');
  if (forAgent && volumes.some((v) => v.type === 'local')) throw new Error('Agent backups need remote volumes (local volumes live on the Vaultbase host)');
  const d = new Date();
  const dbName = database.split(/[\\/]/).pop();
  const keyBase = `${safe(server.name)}/${safe(dbName)}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${safe(server.name)}-${safe(dbName)}-${r.backupType}-${stamp(d)}-${job.snapshot_id.slice(-6).toLowerCase()}`;
  const refs = r.backupType === 'incremental' ? requiredChain(r.parent).map(snapshotForPayload) : [];
  return {
    job_id: job.id, snapshot_id: snap.id,
    server: { id: server.id, name: server.name, type: server.type, host: server.host, port: server.port, username: server.username, secret: server.secret, options: server.options },
    ssh: sshOf(server), database, backup_type: r.backupType, strategy: plan.strategy, compression: plan.compression, compression_level: plan.options?.compression_level, encrypted: !!plan.encrypted,
    encryption_key: forAgent && plan.encrypted ? config.backup.encryptionKey : undefined,
    volumes, key_base: keyBase, plan_options: plan.options || {},
    chain: { parent: r.parent ? snapshotForPayload(r.parent) : null, base: r.base ? snapshotForPayload(r.base) : null, refs },
    hooks: { pre_backup: settings.pre_backup_hook, post_backup: settings.post_backup_hook },
  };
}

function restorePayloadFor(job, snap, server, targetDatabase, options, forAgent) {
  const chain = requiredChain(snap).map(snapshotForPayload);
  for (const s of chain) if (!s.copies.some((c) => c.status === 'uploaded')) throw new Error(`Artifact ${s.filename} has no available copy`);
  if (forAgent && chain.some((s) => s.encrypted)) chain.forEach((s) => (s.encryption_key = config.backup.encryptionKey));
  const settings = getSettings(job.org_id);
  return {
    job_id: job.id,
    server: { id: server.id, name: server.name, type: server.type, host: server.host, port: server.port, username: server.username, secret: server.secret, options: server.options },
    ssh: sshOf(server), target_database: targetDatabase, source_database: snap.database_name, chain, options: options || {},
    hooks: { post_restore: settings.post_restore_hook },
  };
}

export function buildRestorePayload(job, forAgent = false) {
  const { target_server_id, target_database, pitr } = job.payload;
  let { snapshot_id, options = {} } = job.payload;
  const server = repo.get('servers', target_server_id);
  if (!server) throw new Error('Target server no longer exists');
  if (pitr) {
    let r = resolvePitr(job.org_id, pitr.server_id, pitr.database, pitr.target_time);
    // "Capture latest changes first": when no log reaches the chosen moment, the backup taken just now is the closest state.
    const captured = job.payload.wait_for ? repo.get('jobs', job.payload.wait_for)?.snapshot_id : null;
    const cap = captured ? repo.get('snapshots', captured) : null;
    if (cap?.status === 'completed' && r?.mode !== 'log') r = { snapshot: cap, mode: 'captured', stop_at: null };
    if (!r) throw new Error(`No backup of ${pitr.database} reaches back to ${new Date(pitr.target_time).toISOString()}`);
    snapshot_id = r.snapshot.id;
    options = { ...options, ...(r.stop_at ? { stop_at: r.stop_at } : {}) };
    jobLog(job.id, 'info', r.mode === 'captured' ? `Point in time ${new Date(pitr.target_time).toISOString()}: restoring the backup captured just now (${r.snapshot.backup_type} ${r.snapshot.created_at})` : r.mode === 'log'
      ? `Point in time ${new Date(pitr.target_time).toISOString()}: replaying the chain up to ${r.snapshot.backup_type} ${r.snapshot.created_at} and stopping inside its log`
      : `Point in time ${new Date(pitr.target_time).toISOString()}: no engine log covers it, using the closest earlier restore point (${r.snapshot.backup_type} ${r.snapshot.created_at})`);
    repo.update('jobs', job.id, { snapshot_id });
  }
  const snap = repo.get('snapshots', snapshot_id);
  if (!snap) throw new Error('Backup no longer exists');
  return restorePayloadFor(job, snap, server, target_database, options, forAgent);
}

// ---------- point-in-time recovery ----------
const tsOf = (v) => (v == null ? null : typeof v === 'number' ? v : Date.parse(v));
/** Continuous windows covered by native log chains of a database: [{from, to, plan_id, full_id}]. */
export function pitrWindows(orgId, serverId, database) {
  const rows = repo.query('snapshots', "SELECT * FROM snapshots WHERE org_id = ? AND server_id = ? AND database_name = ? AND status = 'completed' AND method = 'native' AND chain_key LIKE '%|native' ORDER BY created_at", orgId, serverId, database);
  const out = [];
  for (const full of rows.filter((r) => r.backup_type === 'full')) {
    const from = tsOf(full.meta?.pitr_from) ?? tsOf(full.created_at);
    const members = rows.filter((r) => r.id === full.id || r.base_id === full.id);
    const to = Math.max(...members.map((r) => tsOf(r.meta?.pitr_to) ?? tsOf(r.completed_at || r.created_at)));
    out.push({ from, to, plan_id: full.plan_id, full_id: full.id, restore_points: members.length });
  }
  return out;
}

/** Pick what to restore for "database as it was at targetMs". mode 'log' stops inside a log; 'point' falls back. */
export function resolvePitr(orgId, serverId, database, targetMs) {
  const T = Number(targetMs);
  const win = pitrWindows(orgId, serverId, database).filter((w) => w.from <= T && T <= w.to).sort((a, b) => b.from - a.from)[0];
  if (win) {
    const members = repo.query('snapshots', "SELECT * FROM snapshots WHERE (id = ? OR base_id = ?) AND status = 'completed'", win.full_id, win.full_id)
      .map((r) => ({ r, to: tsOf(r.meta?.pitr_to) ?? tsOf(r.completed_at || r.created_at) }))
      .filter((x) => x.to >= T && (x.r.backup_type === 'full' || stopsInside(x.r))).sort((a, b) => a.to - b.to || (a.r.backup_type === 'full' ? -1 : 1));
    if (members.length) {
      const snap = members[0].r;
      return { snapshot: snap, mode: snap.backup_type === 'full' ? 'point' : 'log', stop_at: snap.backup_type === 'full' ? null : T };
    }
  }
  const point = repo.query('snapshots', "SELECT * FROM snapshots WHERE org_id = ? AND server_id = ? AND database_name = ? AND status = 'completed' AND file_missing = 0 AND created_at <= ? ORDER BY created_at DESC LIMIT 1",
    orgId, serverId, database, new Date(T).toISOString())[0];
  return point ? { snapshot: point, mode: 'point', stop_at: null } : null;
}

export function enqueuePitrRestore({ orgId, sourceServer, database, targetMs, targetServer, targetDatabase, options = {}, userId = null, waitFor = null }) {
  const fam = (t) => (t === 'mariadb' ? 'mysql' : t === 'valkey' ? 'redis' : t);
  if (fam(sourceServer.type) !== fam(targetServer.type)) throw Object.assign(new Error(`Cannot restore a ${sourceServer.type} backup into a ${targetServer.type} server`), { status: 422 });
  if (!waitFor && !resolvePitr(orgId, sourceServer.id, database, targetMs)) throw Object.assign(new Error('No backup of this database is older than that time'), { status: 422 });
  return repo.insert('jobs', {
    org_id: orgId, kind: 'restore', status: 'queued', title: `Point-in-time restore ${database} @ ${new Date(targetMs).toISOString().replace('.000', '')} → ${targetServer.name} / ${targetDatabase}`,
    lock_key: `restore|${targetServer.id}|${targetDatabase}`, server_id: targetServer.id, agent_id: targetServer.agent_id || null, created_by: userId,
    payload: { pitr: { server_id: sourceServer.id, database, target_time: Number(targetMs) }, target_server_id: targetServer.id, target_database: targetDatabase, options, ...(waitFor ? { wait_for: waitFor } : {}) },
  });
}

/** 'wait' while a prerequisite job runs, 'fail' when it did not complete, null when the job may start. */
export function jobBlocked(job) {
  const dep = job.payload?.wait_for;
  if (!dep) return null;
  const d = repo.get('jobs', dep);
  if (!d || ['failed', 'cancelled'].includes(d.status)) return 'fail';
  return d.status === 'completed' ? null : 'wait';
}

// ---------- restore drills ----------
/**
 * Newest restore point of a database that a drill can restore into its scratch target. Physical images rebuild a data
 * directory, and native MySQL/MongoDB chains only replay under the original name, so those are passed over.
 */
export function latestRestorePoint(serverId, database, { renamed = true } = {}) {
  const server = repo.get('servers', serverId);
  const sameName = renamed && !!(server && driverFor(server.type).native?.requiresSameName);
  const rows = repo.query('snapshots', "SELECT * FROM snapshots WHERE server_id = ? AND database_name = ? AND status = 'completed' AND file_missing = 0 ORDER BY created_at DESC LIMIT 200", serverId, database);
  return rows.find((r) => restorableElsewhere(r, sameName)) || null;
}
export const drillRestorePoint = (drill) => latestRestorePoint(drill.source_server_id, drill.source_database, { renamed: drill.source_database !== drill.target_database });

export function enqueueDrill(drill, { userId = null, trigger = 'manual' } = {}) {
  const target = repo.get('servers', drill.target_server_id);
  if (!target) throw new Error('Drill target server no longer exists');
  return repo.insert('jobs', {
    org_id: drill.org_id, kind: 'drill', status: 'queued', title: `Restore drill "${drill.name}"`,
    lock_key: `restore|${target.id}|${drill.target_database}`, server_id: target.id, agent_id: target.agent_id || null, created_by: userId,
    payload: { drill_id: drill.id, trigger },
  });
}

export function buildDrillPayload(job, forAgent = false) {
  const drill = repo.get('drills', job.payload.drill_id);
  if (!drill) throw new Error('Drill was deleted');
  const server = repo.get('servers', drill.target_server_id);
  if (!server) throw new Error('Drill target server no longer exists');
  const snap = drillRestorePoint(drill);
  if (!snap) throw new Error('No completed backup of the source database can be restored into the drill target');
  repo.update('jobs', job.id, { snapshot_id: snap.id });
  jobLog(job.id, 'info', `Drilling ${snap.backup_type} restore point from ${snap.created_at} into ${server.name} / ${drill.target_database}`);
  const options = { drop: true, ...(drill.options?.mask?.length ? { mask: drill.options.mask } : {}) };
  return {
    ...restorePayloadFor(job, snap, server, drill.target_database, options, forAgent),
    checks: drill.checks || [], drop_after: drill.options?.drop_after !== false,
    point: { id: snap.id, created_at: snap.created_at, backup_type: snap.backup_type },
  };
}

export function finalizeDrill(job, report) {
  const drill = repo.get('drills', job.payload.drill_id);
  const failed = (report.checks || []).filter((c) => !c.ok);
  const status = report.passed ? 'completed' : 'failed';
  repo.update('jobs', job.id, { status, result: report, progress: 1, finished_at: now(), error: report.passed ? null : `${failed.length} check(s) failed: ${failed.map((c) => c.name).join(', ')}`.slice(0, 500) });
  if (drill) repo.update('drills', drill.id, { last_run_at: now(), last_status: report.passed ? 'passed' : 'failed', last_result: report, last_job_id: job.id });
  events.emit('job', { id: job.id, status });
  if (!report.passed) {
    notify(job.org_id, 'drill_failed', { body: `Restore drill "${drill?.name}" failed.`, fields: { Checks: failed.map((c) => `${c.name}: ${c.detail}`).join('; ').slice(0, 900) }, error: failed[0]?.detail, action_url: `${config.appUrl}/#/jobs/${job.id}` });
  } else if (getSettings(job.org_id).notify_on_success) {
    notify(job.org_id, 'drill_succeeded', { body: `Restore drill "${drill?.name}" passed (${report.checks.length} checks).`, action_url: `${config.appUrl}/#/jobs/${job.id}` });
  }
}

// ---------- replication ----------
export function enqueueReplicate(orgId, snapshotIds, volumeIds, title) {
  if (!snapshotIds.length || !volumeIds.length) return null;
  return repo.insert('jobs', {
    org_id: orgId, kind: 'replicate', status: 'queued', title: title || `Copy ${snapshotIds.length} backup(s) to ${volumeIds.length} volume(s)`,
    lock_key: `replicate|${orgId}`, payload: { snapshot_ids: snapshotIds, volume_ids: volumeIds },
  });
}

export function buildReplicateItems(job) {
  const vols = (job.payload.volume_ids || []).map(volumeWithSecrets).filter(Boolean);
  const items = [];
  for (const id of job.payload.snapshot_ids || []) {
    const snap = repo.get('snapshots', id);
    if (!snap || snap.status !== 'completed') continue;
    const done = new Set(repo.all('snapshot_copies', { snapshot_id: id }).filter((c) => c.status === 'uploaded').map((c) => c.volume_id));
    const targets = vols.filter((v) => !done.has(v.id));
    if (targets.length) items.push({ snapshot: snapshotForPayload(snap), volumes: targets });
  }
  return items;
}

export function finalizeReplicate(job, results) {
  tx(() => {
    for (const r of results) {
      const existing = repo.find('snapshot_copies', { snapshot_id: r.snapshot_id, volume_id: r.volume_id });
      const row = { path: r.path, status: r.status, error: r.error || null, immutable_until: r.immutable_until || null, verified_at: r.status === 'uploaded' ? now() : null };
      if (existing) repo.update('snapshot_copies', existing.id, row);
      else repo.insert('snapshot_copies', { snapshot_id: r.snapshot_id, volume_id: r.volume_id, ...row });
      if (r.status === 'uploaded') repo.update('snapshots', r.snapshot_id, { file_missing: false });
    }
  });
  const failed = results.filter((r) => r.status !== 'uploaded');
  const summary = { copied: results.length - failed.length, failed: failed.length };
  repo.update('jobs', job.id, { status: failed.length ? 'failed' : 'completed', result: summary, progress: 1, finished_at: now(), error: failed.length ? `${failed.length} copy(ies) failed: ${failed[0].error}` : null });
  jobLog(job.id, failed.length ? 'error' : 'info', `${summary.copied} copy(ies) written, ${summary.failed} failed`);
  events.emit('job', { id: job.id, status: failed.length ? 'failed' : 'completed' });
  if (failed.length) notify(job.org_id, 'replication_failed', { body: `${failed.length} backup copy(ies) could not be written to a replica volume.`, error: failed[0].error, action_url: `${config.appUrl}/#/jobs/${job.id}` });
}

// ---------- immutability ----------
/** ISO date until which some copy of the snapshot cannot be deleted (S3 Object Lock), or null. */
export function immutableUntil(snapshotId, nowIso = now()) {
  return q.get('SELECT MAX(immutable_until) u FROM snapshot_copies WHERE snapshot_id = ? AND immutable_until > ?', snapshotId, nowIso)?.u || null;
}

// ---------- storage usage samples (forecast) ----------
export function sampleUsage(day = now().slice(0, 10)) {
  for (const o of repo.all('organizations')) {
    const total = q.get("SELECT COALESCE(SUM(size),0) b FROM snapshots WHERE org_id = ? AND status = 'completed'", o.id).b;
    q.run('INSERT INTO usage_samples (org_id, volume_id, day, bytes) VALUES (?, ?, ?, ?) ON CONFLICT(org_id, volume_id, day) DO UPDATE SET bytes = excluded.bytes', o.id, '*', day, total);
    for (const v of q.all("SELECT c.volume_id id, COALESCE(SUM(s.size),0) b FROM snapshot_copies c JOIN snapshots s ON s.id = c.snapshot_id WHERE s.org_id = ? AND c.status = 'uploaded' AND c.volume_id IS NOT NULL GROUP BY c.volume_id", o.id)) {
      q.run('INSERT INTO usage_samples (org_id, volume_id, day, bytes) VALUES (?, ?, ?, ?) ON CONFLICT(org_id, volume_id, day) DO UPDATE SET bytes = excluded.bytes', o.id, v.id, day, v.b);
    }
  }
}

// ---------- finalisation ----------
export async function finalizeBackup(job, result) {
  const snap = repo.get('snapshots', job.snapshot_id);
  tx(() => {
    repo.update('snapshots', snap.id, {
      status: 'completed', filename: result.filename, size: result.size, raw_size: result.raw_size, checksum: result.checksum,
      method: result.method, meta: result.meta, duration_ms: result.duration_ms, completed_at: now(), error: null,
    });
    for (const c of result.copies) repo.insert('snapshot_copies', { snapshot_id: snap.id, volume_id: c.volume_id, path: c.path, status: c.status, error: c.error || null, immutable_until: c.immutable_until || null });
    repo.update('jobs', job.id, { status: 'completed', result, progress: 1, finished_at: now() });
  });
  jobLog(job.id, 'info', 'Backup completed');
  events.emit('job', { id: job.id, status: 'completed' });
  const settings = getSettings(job.org_id);
  if (settings.notify_on_success) {
    notify(job.org_id, 'backup_succeeded', {
      body: `${snap.backup_type} backup of ${snap.server_name} / ${snap.database_name} completed.`,
      fields: { Server: snap.server_name, Database: snap.database_name, Type: snap.backup_type, Size: result.size }, action_url: `${config.appUrl}/#/jobs/${job.id}`,
    });
  }
  const plan = snap.plan_id ? repo.get('plans', snap.plan_id) : null;
  const replicas = (plan?.replica_volume_ids || []).filter((id) => !result.copies.some((c) => c.volume_id === id && c.status === 'uploaded'));
  if (replicas.length) {
    const rj = enqueueReplicate(job.org_id, [snap.id], replicas, `Replicate ${snap.server_name} / ${snap.database_name} ${snap.backup_type}`);
    jobLog(job.id, 'info', `Replica copy queued (job ${rj.id})`);
    events.emit('enqueue');
  }
  if (snap.plan_id) {
    try { await applyRetention(snap.plan_id, snap.database_name); } catch (e) { jobLog(job.id, 'warn', 'Retention failed: ' + e.message); }
  }
}

export function failJob(job, err, { cancelled = false } = {}) {
  const status = cancelled ? 'cancelled' : 'failed';
  const msg = err?.message || String(err);
  repo.update('jobs', job.id, { status, error: msg, finished_at: now() });
  jobLog(job.id, cancelled ? 'warn' : 'error', cancelled ? 'Job cancelled' : msg);
  if (job.kind === 'backup' && job.snapshot_id) repo.update('snapshots', job.snapshot_id, { status, error: msg, completed_at: now() });
  events.emit('job', { id: job.id, status });
  if (cancelled) return;
  const snap = job.snapshot_id ? repo.get('snapshots', job.snapshot_id) : null;
  const target = job.server_id ? repo.get('servers', job.server_id) : null;
  if (job.kind === 'backup' || job.kind === 'restore') {
    notify(job.org_id, job.kind === 'backup' ? 'backup_failed' : 'restore_failed', {
      body: `${job.title} failed.`,
      fields: { Server: target?.name || snap?.server_name || '-', Database: job.payload?.target_database || snap?.database_name || '-', Time: new Date().toISOString() },
      error: msg, action_url: `${config.appUrl}/#/jobs/${job.id}`,
    });
  }
}

export function finalizeRestore(job, result) {
  // Restoring over the source of a native chain forks its history (new SQL Server recovery fork, rewritten binlog/oplog):
  // later logs no longer apply on top of the old full, so the next backup of those chains is promoted to a full.
  const { target_server_id: sid, target_database: tdb } = job.payload || {};
  if (sid && tdb) {
    for (const plan of repo.all('plans', { server_id: sid }).filter((p) => p.strategy === 'native' && (p.databases || []).includes(tdb))) {
      q.run('INSERT INTO chain_barriers (chain_key, at) VALUES (?, ?) ON CONFLICT(chain_key) DO UPDATE SET at = excluded.at', chainKey(plan.id, tdb, 'native', 'incremental'), now());
    }
  }
  repo.update('jobs', job.id, { status: 'completed', result, progress: 1, finished_at: now() });
  events.emit('job', { id: job.id, status: 'completed' });
  if (getSettings(job.org_id).notify_on_success) notify(job.org_id, 'restore_succeeded', { body: `${job.title} completed.`, action_url: `${config.appUrl}/#/jobs/${job.id}` });
}

// ---------- retention ----------
const isoWeek = (d) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${Math.ceil(((t - y) / 86400000 + 1) / 7)}`;
};

/** Pure: returns ids of restore points to keep. points sorted newest first. */
export function pointsToKeep(points, policy, nowMs = Date.now()) {
  const keep = new Set();
  if (!points.length) return keep;
  keep.add(points[0].id); // never delete the newest restore point
  if (!policy || policy.mode === 'none') { points.forEach((p) => keep.add(p.id)); return keep; }
  if (policy.mode === 'simple') {
    const days = Number(policy.days ?? 30);
    for (const p of points) if (nowMs - Date.parse(p.created_at) <= days * 86400000) keep.add(p.id);
    return keep;
  }
  if (policy.mode === 'count') { points.slice(0, Math.max(1, Number(policy.count || 10))).forEach((p) => keep.add(p.id)); return keep; }
  // GFS: everything from the last `recent_hours`, then one point per day / ISO week / month / year
  const recentMs = Number(policy.recent_hours ?? 24) * 3600000;
  for (const p of points) if (nowMs - Date.parse(p.created_at) <= recentMs) keep.add(p.id);
  const tier = (n, keyFn) => {
    if (!n) return; const seen = new Set();
    for (const p of points) { const k = keyFn(new Date(p.created_at)); if (seen.has(k)) continue; seen.add(k); keep.add(p.id); if (seen.size >= n) break; }
  };
  tier(Number(policy.daily ?? 7), (d) => d.toISOString().slice(0, 10));
  tier(Number(policy.weekly ?? 4), isoWeek);
  tier(Number(policy.monthly ?? 12), (d) => d.toISOString().slice(0, 7));
  tier(Number(policy.yearly ?? 0), (d) => String(d.getUTCFullYear()));
  return keep;
}

export async function applyRetention(planId, database) {
  const plan = repo.get('plans', planId);
  if (!plan) return;
  const policy = plan.retention || { mode: 'gfs', daily: 7, weekly: 4, monthly: 12 };
  const all = repo.query('snapshots', `SELECT * FROM snapshots WHERE plan_id = ? AND database_name = ? AND status IN ('completed','failed','cancelled') ORDER BY created_at DESC`, planId, database);
  const doomed = new Set();
  // regular chains
  const points = all.filter((s) => s.status === 'completed' && s.backup_type !== 'snapshot');
  const keepPoints = pointsToKeep(points, policy);
  const needed = new Set();
  // Locked and immutable (Object Lock) restore points keep their whole chain: deleting a base would orphan them.
  for (const p of points) if (keepPoints.has(p.id) || p.locked || immutableUntil(p.id)) { try { requiredChain(p).forEach((x) => needed.add(x.id)); } catch { needed.add(p.id); } }
  for (const p of points) if (!needed.has(p.id)) doomed.add(p.id);
  // snapshots: keep newest N (0 = forever)
  const snapKeep = Number(policy.snapshots_keep ?? 0);
  if (snapKeep > 0) all.filter((s) => s.status === 'completed' && s.backup_type === 'snapshot' && !s.locked).slice(snapKeep).forEach((s) => doomed.add(s.id));
  // failed records
  const failedDays = Number(getSettings(plan.org_id).failed_snapshot_retention_days || 14);
  for (const s of all) if (s.status !== 'completed' && Date.now() - Date.parse(s.created_at) > failedDays * 86400000) doomed.add(s.id);
  const ids = [...doomed].filter((id) => !all.find((s) => s.id === id)?.locked && !immutableUntil(id));
  if (ids.length) await deleteSnapshots(ids, { reason: 'retention' });
  return ids;
}

// ---------- deletion ----------
/** Snapshots that depend on any of `ids` (transitively). */
export function dependentsOf(ids) {
  const out = new Set(); let frontier = [...ids];
  while (frontier.length) {
    const rows = q.all(`SELECT id FROM snapshots WHERE (parent_id IN (${frontier.map(() => '?').join(',')}) OR base_id IN (${frontier.map(() => '?').join(',')})) AND status != 'deleting'`, ...frontier, ...frontier);
    frontier = rows.map((r) => r.id).filter((id) => !out.has(id) && !ids.includes(id));
    frontier.forEach((id) => out.add(id));
  }
  return [...out];
}

export async function deleteSnapshots(ids, { log = () => {}, reason = 'manual' } = {}) {
  let deleted = 0;
  for (const id of ids) {
    const s = repo.get('snapshots', id);
    if (!s || s.locked) continue;
    if (s.status === 'running' || s.status === 'pending') continue;
    const until = immutableUntil(id);
    if (until) {
      repo.update('snapshots', id, { status: 'completed', error: `Immutable until ${until} (Object Lock): kept` });
      log('warn', `${s.filename} is immutable until ${until}: kept`);
      continue;
    }
    repo.update('snapshots', id, { status: 'deleting' });
    const copies = repo.all('snapshot_copies', { snapshot_id: id });
    let remaining = 0;
    for (const c of copies) {
      const v = c.volume_id ? repo.get('volumes', c.volume_id) : null;
      if (!v || !c.path) { repo.del('snapshot_copies', c.id); continue; }
      const st = storageFor(v);
      try {
        await st.del(c.path); await st.del(c.path + '.vbm').catch(() => {});
        repo.del('snapshot_copies', c.id);
      } catch (e) {
        remaining++; repo.update('snapshot_copies', c.id, { error: 'Delete failed: ' + e.message });
        log('warn', `Could not delete ${c.path} on ${v.name}: ${e.message}`);
      } finally { await st.close?.(); }
    }
    if (remaining) repo.update('snapshots', id, { status: 'completed', error: `Deletion incomplete (${reason}): files remain on ${remaining} volume(s)` });
    else { repo.del('snapshots', id); deleted++; }
  }
  return deleted;
}

// ---------- verification ----------
export async function verifyFiles(orgId, log = () => {}) {
  const snaps = repo.query('snapshots', "SELECT * FROM snapshots WHERE org_id = ? AND status = 'completed'", orgId);
  const missing = [];
  for (const s of snaps) {
    const copies = repo.all('snapshot_copies', { snapshot_id: s.id });
    let ok = 0;
    for (const c of copies) {
      if (!c.volume_id) continue;
      const v = repo.get('volumes', c.volume_id); const st = storageFor(v);
      try {
        const exists = await st.exists(c.path);
        repo.update('snapshot_copies', c.id, { status: exists ? 'uploaded' : 'missing', verified_at: now(), error: exists ? null : 'File missing' });
        if (exists) ok++;
      } catch (e) { log('warn', `${v.name}: ${e.message}`); ok++; /* unreachable volume ≠ missing file */ }
      finally { await st.close?.(); }
    }
    const isMissing = copies.length > 0 && ok === 0;
    if (isMissing !== s.file_missing) repo.update('snapshots', s.id, { file_missing: isMissing });
    if (isMissing) missing.push(s);
  }
  log('info', `Verified ${snaps.length} backups: ${missing.length} missing`);
  // Self-healing: a copy that vanished from one volume is rewritten from a copy that still exists.
  const repair = q.all("SELECT DISTINCT c.snapshot_id sid, c.volume_id vid FROM snapshot_copies c JOIN snapshots s ON s.id = c.snapshot_id WHERE s.org_id = ? AND s.status = 'completed' AND c.status = 'missing' AND c.volume_id IS NOT NULL AND EXISTS (SELECT 1 FROM snapshot_copies o WHERE o.snapshot_id = c.snapshot_id AND o.status = 'uploaded')", orgId);
  if (repair.length) {
    // One job per volume: a job copies every listed backup to every listed volume, and a backup must only be
    // rewritten where it went missing (never spread to volumes it was not on).
    for (const vid of new Set(repair.map((r) => r.vid))) {
      const sids = repair.filter((r) => r.vid === vid).map((r) => r.sid);
      const j = enqueueReplicate(orgId, sids, [vid], `Repair ${sids.length} missing copy(ies) on "${repo.get('volumes', vid)?.name || vid}"`);
      log('info', `Queued repair of ${sids.length} missing copy(ies) from surviving copies (job ${j.id})`);
    }
    events.emit('enqueue');
  }
  if (missing.length) {
    notify(orgId, 'files_missing', {
      body: `${missing.length} backup file(s) are missing from every volume.`,
      fields: { Backups: missing.slice(0, 10).map((s) => `${s.server_name}/${s.database_name} ${s.created_at}`).join(', ') },
      action_url: `${config.appUrl}/#/backups?file_missing=1`,
    });
  }
  return { checked: snaps.length, missing: missing.length };
}
