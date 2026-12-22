// Remote agent: runs next to databases that Vaultbase cannot reach. Outbound HTTPS only.
//   VAULTBASE_URL=https://vaultbase.example.com VAULTBASE_AGENT_TOKEN=vba_... node src/agent.js
import os from 'node:os';
import { config } from './config.js';
import { executeBackup, executeRestore, executeDrill } from './backup/engine.js';

const URL_ = config.agent.url, TOKEN = config.agent.token;
if (!URL_ || !TOKEN) { console.error('Set VAULTBASE_URL and VAULTBASE_AGENT_TOKEN'); process.exit(1); }

const running = new Map(); // jobId → {ac, buffer[]}
const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', 'x-agent-version': config.version, 'x-agent-hostname': os.hostname() };

async function api(path, body) {
  const r = await fetch(`${URL_}/agent/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${j.error || ''}`);
  return j;
}

async function flushLogs(id) {
  const st = running.get(id);
  if (!st || !st.buffer.length) return;
  const lines = st.buffer.splice(0, st.buffer.length);
  try { const r = await api(`/jobs/${id}/logs`, { lines }); if (r.cancel) st.ac.abort(); }
  catch (e) { st.buffer.unshift(...lines); console.error('[agent] log flush failed:', e.message); }
}

async function runJob(job, payload) {
  const ac = new AbortController(); const buffer = [];
  running.set(job.id, { ac, buffer });
  const log = (level, message) => { buffer.push({ level, message }); console.log(`[${job.id.slice(-6)}] ${level}: ${message}`); };
  const flusher = setInterval(() => flushLogs(job.id), 5000);
  const timeout = job.timeout_minutes ? setTimeout(() => { log('error', 'Timeout'); ac.abort(); }, job.timeout_minutes * 60000) : null;
  try {
    const exec = { backup: executeBackup, restore: executeRestore, drill: executeDrill }[job.kind];
    if (!exec) throw new Error('Unsupported job kind ' + job.kind);
    const result = await exec(payload, { log, signal: ac.signal });
    await flushLogs(job.id);
    await api(`/jobs/${job.id}/complete`, { result });
  } catch (e) {
    await flushLogs(job.id);
    await api(`/jobs/${job.id}/fail`, { error: e.message, cancelled: ac.signal.aborted }).catch((x) => console.error('[agent]', x.message));
  } finally { clearInterval(flusher); clearTimeout(timeout); running.delete(job.id); }
}

async function heartbeat() {
  try {
    const r = await api('/heartbeat', { running: [...running.keys()] });
    for (const id of r.cancel || []) running.get(id)?.ac.abort();
  } catch (e) { console.error('[agent] heartbeat failed:', e.message); }
}

async function loop() {
  console.log(`[agent] Vaultbase agent ${config.version} → ${URL_} (concurrency ${config.workerConcurrency})`);
  setInterval(heartbeat, 30000); heartbeat();
  for (;;) {
    try {
      while (running.size < config.workerConcurrency) {
        const { job, payload } = await api('/claim');
        if (!job) break;
        console.log(`[agent] claimed ${job.kind} job ${job.id}`);
        runJob(job, payload);
      }
    } catch (e) { console.error('[agent] claim failed:', e.message); }
    await new Promise((r) => setTimeout(r, config.agent.pollSeconds * 1000));
  }
}
loop();
