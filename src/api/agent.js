import express from 'express';
import { config } from '../config.js';
import { repo, q, now } from '../db.js';
import { sha256 } from '../crypto.js';
import {
  buildBackupPayload, buildRestorePayload, finalizeBackup, finalizeRestore, failJob, jobLog, events,
  buildDrillPayload, finalizeDrill, jobBlocked,
} from '../jobs/service.js';

const majorMinor = (v) => String(v || '').split('.').slice(0, 2).join('.');

function agentAuth(req, res, next) {
  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
  const agent = tok && repo.find('agents', { token_hash: sha256(tok) });
  if (!agent) return res.status(401).json({ error: 'Invalid agent token' });
  const v = req.headers['x-agent-version'];
  if (v && majorMinor(v) !== majorMinor(config.version)) return res.status(426).json({ error: `Agent version ${v} does not match server ${config.version} (major.minor must match)` });
  req.agent = agent;
  repo.update('agents', agent.id, { last_seen_at: now(), version: v || agent.version, hostname: req.headers['x-agent-hostname'] || agent.hostname });
  next();
}

const ownedJob = (req) => {
  const job = repo.get('jobs', req.params.id);
  if (!job || job.agent_id !== req.agent.id) throw Object.assign(new Error('Job not found'), { status: 404 });
  return job;
};

export function agentRoutes() {
  const r = express.Router();
  r.use(agentAuth);
  r.post('/heartbeat', (req, res) => {
    const ids = (req.body.running || []).filter(Boolean);
    const cancel = [];
    for (const id of ids) {
      const j = repo.get('jobs', id);
      if (!j || j.agent_id !== req.agent.id) { cancel.push(id); continue; }
      repo.update('jobs', id, { heartbeat_at: now() });
      if (j.cancel_requested || j.status !== 'running') cancel.push(id);
    }
    res.json({ cancel, server_version: config.version });
  });
  r.post('/claim', (req, res) => {
    for (let i = 0; i < 5; i++) {
      const busy = q.all("SELECT DISTINCT lock_key FROM jobs WHERE status = 'running' AND lock_key IS NOT NULL").map((x) => x.lock_key);
      const candidates = repo.query('jobs', `SELECT * FROM jobs WHERE status = 'queued' AND agent_id = ? ${busy.length ? `AND lock_key NOT IN (${busy.map(() => '?').join(',')})` : ''} ORDER BY created_at ASC LIMIT 25`, req.agent.id, ...busy);
      let job = null;
      for (const c of candidates) {
        const b = jobBlocked(c);
        if (b === 'fail') { failJob(c, new Error('The backup this job waits for did not complete')); continue; }
        if (!b) { job = c; break; }
      }
      if (!job) return res.json({ job: null });
      const claimed = q.run("UPDATE jobs SET status = 'running', started_at = ?, heartbeat_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'", now(), now(), job.id).changes;
      if (!claimed) continue;
      try {
        const payload = job.kind === 'backup' ? buildBackupPayload(job, true) : job.kind === 'restore' ? buildRestorePayload(job, true) : job.kind === 'drill' ? buildDrillPayload(job, true) : null;
        if (!payload) throw new Error('Agents only run backups, restores and drills');
        jobLog(job.id, 'info', `Claimed by agent "${req.agent.name}"`);
        events.emit('job', { id: job.id, status: 'running' });
        return res.json({ job: { id: job.id, kind: job.kind, timeout_minutes: job.kind === 'backup' ? repo.get('plans', job.payload.plan_id)?.timeout_minutes : null }, payload });
      } catch (e) { failJob(repo.get('jobs', job.id), e); }
    }
    res.json({ job: null });
  });
  r.post('/jobs/:id/logs', (req, res) => {
    const job = ownedJob(req);
    for (const l of (req.body.lines || []).slice(0, 1000)) jobLog(job.id, l.level || 'info', l.message || '');
    repo.update('jobs', job.id, { heartbeat_at: now() });
    res.json({ cancel: !!repo.get('jobs', job.id).cancel_requested });
  });
  r.post('/jobs/:id/complete', async (req, res) => {
    const job = ownedJob(req);
    if (job.status !== 'running') return res.status(409).json({ error: 'Job is not running' });
    if (job.kind === 'backup') await finalizeBackup(job, req.body.result);
    else if (job.kind === 'drill') finalizeDrill(job, req.body.result || { passed: false, checks: [] });
    else finalizeRestore(job, req.body.result || {});
    res.json({ ok: true });
  });
  r.post('/jobs/:id/fail', (req, res) => {
    const job = ownedJob(req);
    if (job.status === 'running') failJob(job, new Error(req.body.error || 'Agent reported failure'), { cancelled: !!req.body.cancelled });
    res.json({ ok: true });
  });
  return r;
}
