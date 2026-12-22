import { config } from '../config.js';
import { repo, q, now } from '../db.js';
import { executeBackup, executeRestore, executeDrill, executeReplicate } from '../backup/engine.js';
import {
  jobLog, buildBackupPayload, buildRestorePayload, finalizeBackup, finalizeRestore, failJob,
  deleteSnapshots, verifyFiles, applyRetention, events, buildDrillPayload, finalizeDrill,
  buildReplicateItems, finalizeReplicate, jobBlocked,
} from './service.js';

const running = new Map(); // jobId → AbortController
let timer = null, ticking = false;

export const runningJobs = () => [...running.keys()];

export function cancelJob(job) {
  if (['completed', 'failed', 'cancelled'].includes(job.status)) return false;
  repo.update('jobs', job.id, { cancel_requested: true });
  if (job.status === 'queued') { failJob(job, new Error('Cancelled before start'), { cancelled: true }); return true; }
  running.get(job.id)?.abort();
  return true; // agent jobs pick the flag up on their next heartbeat
}

async function runJob(job) {
  const ac = new AbortController();
  running.set(job.id, ac);
  const log = (level, msg) => jobLog(job.id, level, msg);
  repo.update('jobs', job.id, { status: 'running', started_at: now(), attempts: job.attempts + 1, heartbeat_at: now() });
  events.emit('job', { id: job.id, status: 'running' });
  let timeout = null;
  try {
    if (job.kind === 'backup') {
      const payload = buildBackupPayload(job);
      const plan = repo.get('plans', job.payload.plan_id);
      timeout = setTimeout(() => { log('error', `Timeout after ${plan.timeout_minutes} min`); ac.abort(); }, (plan.timeout_minutes || 360) * 60000);
      const result = await executeBackup(payload, {
        log, signal: ac.signal,
        progress: ({ bytes }) => repo.update('jobs', job.id, { heartbeat_at: now(), result: { bytes } }),
      });
      await finalizeBackup(repo.get('jobs', job.id), result);
    } else if (job.kind === 'restore') {
      const payload = buildRestorePayload(job);
      const result = await executeRestore(payload, { log, signal: ac.signal });
      finalizeRestore(repo.get('jobs', job.id), result);
    } else if (job.kind === 'drill') {
      const payload = buildDrillPayload(job);
      const report = await executeDrill(payload, { log, signal: ac.signal });
      finalizeDrill(repo.get('jobs', job.id), report);
    } else if (job.kind === 'replicate') {
      const items = buildReplicateItems(job);
      if (!items.length) log('info', 'Every copy already exists');
      const results = await executeReplicate(items, { log, signal: ac.signal });
      finalizeReplicate(repo.get('jobs', job.id), results);
    } else if (job.kind === 'delete_snapshots') {
      const n = await deleteSnapshots(job.payload.ids || [], { log });
      log('info', `Deleted ${n} backup(s)`);
      repo.update('jobs', job.id, { status: 'completed', result: { deleted: n }, finished_at: now() });
    } else if (job.kind === 'verify_files') {
      const r = await verifyFiles(job.org_id, log);
      repo.update('jobs', job.id, { status: 'completed', result: r, finished_at: now() });
    } else if (job.kind === 'retention') {
      const plans = repo.all('plans', { org_id: job.org_id });
      let n = 0;
      for (const p of plans) {
        const dbs = q.all('SELECT DISTINCT database_name FROM snapshots WHERE plan_id = ?', p.id).map((r) => r.database_name);
        for (const d of dbs) n += (await applyRetention(p.id, d))?.length || 0;
      }
      log('info', `Retention removed ${n} backup(s)`);
      repo.update('jobs', job.id, { status: 'completed', result: { removed: n }, finished_at: now() });
    } else throw new Error('Unknown job kind ' + job.kind);
  } catch (e) {
    const cancelled = ac.signal.aborted && repo.get('jobs', job.id)?.cancel_requested;
    failJob(repo.get('jobs', job.id), e, { cancelled });
  } finally {
    clearTimeout(timeout);
    running.delete(job.id);
    setImmediate(tick);
  }
}

export function tick() {
  if (ticking || !config.enableWorker) return;
  ticking = true;
  try {
    while (running.size < config.workerConcurrency) {
      const busy = q.all("SELECT DISTINCT lock_key FROM jobs WHERE status = 'running' AND lock_key IS NOT NULL").map((r) => r.lock_key);
      const candidates = repo.query('jobs', `SELECT * FROM jobs WHERE status = 'queued' AND agent_id IS NULL AND (run_after IS NULL OR run_after <= ?)
        ${busy.length ? `AND (lock_key IS NULL OR lock_key NOT IN (${busy.map(() => '?').join(',')}))` : ''} ORDER BY created_at ASC LIMIT 25`, now(), ...busy);
      let job = null;
      for (const c of candidates) {
        const b = jobBlocked(c);
        if (b === 'fail') { failJob(c, new Error('The backup this job waits for did not complete')); continue; }
        if (!b) { job = c; break; }
      }
      if (!job) break;
      runJob(job);
    }
  } finally { ticking = false; }
}

export function startQueue() {
  // Jobs that were running when the process died cannot be resumed: re-queue backups, fail restores.
  for (const j of repo.query('jobs', "SELECT * FROM jobs WHERE status = 'running' AND agent_id IS NULL")) {
    if (j.kind === 'restore') failJob(j, new Error('Interrupted by a restart (restores are never retried)'));
    else { repo.update('jobs', j.id, { status: 'queued' }); jobLog(j.id, 'warn', 'Re-queued after restart'); }
  }
  events.on('enqueue', () => setImmediate(tick));
  timer = setInterval(tick, 2000);
  timer.unref();
  tick();
}
export const stopQueue = () => { clearInterval(timer); for (const ac of running.values()) ac.abort(); };
