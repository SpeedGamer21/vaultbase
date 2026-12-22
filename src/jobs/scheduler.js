import { Cron } from 'croner';
import { config } from '../config.js';
import { repo, q, now } from '../db.js';
import { enqueueBackup, enqueueRestore, enqueueSystem, events, jobLog, failJob, enqueueDrill, sampleUsage } from './service.js';
import { notify } from '../notify.js';

let crons = [];

export function validateCron(expr) {
  try { const c = new Cron(expr, { paused: true, timezone: config.tz }); const n = c.nextRun(); c.stop(); return n; }
  catch (e) { throw Object.assign(new Error(`Invalid cron expression "${expr}": ${e.message}`), { status: 422 }); }
}

export function nextRuns(expr, n = 3) {
  try { const c = new Cron(expr, { paused: true, timezone: config.tz }); const r = c.nextRuns(n); c.stop(); return r.map((d) => d.toISOString()); } catch { return []; }
}

function runPlanSchedule(planId, backupType) {
  const plan = repo.get('plans', planId);
  if (!plan?.enabled) return;
  const dbs = plan.databases?.length ? plan.databases : [];
  for (const d of dbs) {
    try { enqueueBackup({ plan, database: d, backupType, trigger: 'schedule' }); }
    catch (e) { console.error(`[scheduler] plan ${plan.name}: ${e.message}`); }
  }
  events.emit('enqueue');
}

function runScheduledRestore(id) {
  const sr = repo.get('scheduled_restores', id);
  if (!sr?.enabled) return;
  // latest completed restore point of the source database (any type except failed)
  const snap = repo.query('snapshots', "SELECT * FROM snapshots WHERE server_id = ? AND database_name = ? AND status = 'completed' ORDER BY created_at DESC LIMIT 1", sr.source_server_id, sr.source_database)[0];
  const target = repo.get('servers', sr.target_server_id);
  repo.update('scheduled_restores', id, { last_run_at: now() });
  if (!snap || !target) {
    const j = enqueueSystem('restore', sr.org_id, {}, `Scheduled restore "${sr.name}"`);
    failJob(j, new Error(!snap ? 'No completed backup of the source database' : 'Target server missing'));
    return;
  }
  try { enqueueRestore({ snapshot: snap, targetServer: target, targetDatabase: sr.target_database, options: sr.options || {}, orgId: sr.org_id }); events.emit('enqueue'); }
  catch (e) { console.error(`[scheduler] restore ${sr.name}: ${e.message}`); }
}

function runDrill(id) {
  const d = repo.get('drills', id);
  if (!d?.enabled) return;
  try { enqueueDrill(d, { trigger: 'schedule' }); events.emit('enqueue'); }
  catch (e) { console.error(`[scheduler] drill ${d.name}: ${e.message}`); }
}

function checkStaleAgentJobs() {
  const cutoff = new Date(Date.now() - config.backup.agentStaleMinutes * 60000).toISOString();
  for (const j of repo.query('jobs', "SELECT * FROM jobs WHERE status = 'running' AND agent_id IS NOT NULL AND heartbeat_at < ?", cutoff)) {
    if (j.kind === 'restore') failJob(j, new Error('Agent went silent: restore aborted (restores are never retried)'));
    else {
      repo.update('jobs', j.id, { status: 'queued', started_at: null });
      if (j.snapshot_id) repo.update('snapshots', j.snapshot_id, { status: 'pending' });
      jobLog(j.id, 'warn', `Agent silent for ${config.backup.agentStaleMinutes} min: job re-queued`);
    }
  }
  // agents offline notification (once per transition)
  for (const a of repo.all('agents')) {
    const offline = !a.last_seen_at || Date.parse(a.last_seen_at) < Date.now() - 5 * 60000;
    const key = `agent_offline_${a.id}`;
    const flagged = q.get('SELECT value FROM settings WHERE org_id = ? AND key = ?', a.org_id, key);
    if (offline && a.last_seen_at && !flagged) {
      q.run('INSERT OR REPLACE INTO settings (org_id, key, value) VALUES (?, ?, ?)', a.org_id, key, '1');
      notify(a.org_id, 'agent_offline', { body: `Agent "${a.name}" has not reported since ${a.last_seen_at}.` });
    } else if (!offline && flagged) q.run('DELETE FROM settings WHERE org_id = ? AND key = ?', a.org_id, key);
  }
}

export function reloadSchedules() {
  for (const c of crons) c.stop();
  crons = [];
  const opts = { timezone: config.tz, protect: true, catch: (e) => console.error('[scheduler]', e) };
  for (const plan of repo.all('plans', { enabled: 1 })) {
    for (const s of plan.schedules || []) {
      if (!s?.cron || s.enabled === false) continue;
      try { crons.push(new Cron(s.cron, { ...opts, name: `plan:${plan.id}:${s.type}` }, () => runPlanSchedule(plan.id, s.type))); }
      catch (e) { console.error(`[scheduler] bad cron on plan ${plan.name}: ${e.message}`); }
    }
  }
  for (const sr of repo.all('scheduled_restores', { enabled: 1 })) {
    try { crons.push(new Cron(sr.cron, { ...opts, name: `restore:${sr.id}` }, () => runScheduledRestore(sr.id))); }
    catch (e) { console.error(`[scheduler] bad cron on scheduled restore ${sr.name}: ${e.message}`); }
  }
  for (const d of repo.all('drills', { enabled: 1 })) {
    if (!d.cron) continue;
    try { crons.push(new Cron(d.cron, { ...opts, name: `drill:${d.id}` }, () => runDrill(d.id))); }
    catch (e) { console.error(`[scheduler] bad cron on drill ${d.name}: ${e.message}`); }
  }
  if (config.backup.verifyFiles) {
    crons.push(new Cron(config.backup.verifyCron, opts, () => {
      for (const o of repo.all('organizations')) enqueueSystem('verify_files', o.id, {}, 'Verify backup files');
      events.emit('enqueue');
    }));
  }
  crons.push(new Cron('17 * * * *', opts, () => {
    for (const o of repo.all('organizations')) enqueueSystem('retention', o.id, {}, 'Apply retention policies');
    q.run('DELETE FROM sessions WHERE expires_at < ?', now());
    try { sampleUsage(); } catch (e) { console.error('[scheduler] usage sample:', e.message); }
    q.run("DELETE FROM job_logs WHERE job_id IN (SELECT id FROM jobs WHERE kind IN ('retention','verify_files') AND finished_at < ?)", new Date(Date.now() - 7 * 86400000).toISOString());
    q.run("DELETE FROM jobs WHERE kind IN ('retention','verify_files') AND finished_at < ?", new Date(Date.now() - 7 * 86400000).toISOString());
    events.emit('enqueue');
  }));
  crons.push(new Cron('* * * * *', opts, checkStaleAgentJobs));
  try { sampleUsage(); } catch (e) { console.error('[scheduler] usage sample:', e.message); }
}

export const stopSchedules = () => { for (const c of crons) c.stop(); crons = []; };
export const scheduleSummary = () => crons.filter((c) => c.name).map((c) => ({ name: c.name, next: c.nextRun()?.toISOString() }));
