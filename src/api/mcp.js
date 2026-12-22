// Minimal MCP server (Streamable HTTP transport, JSON responses). Auth: API token (Bearer).
import express from 'express';
import { repo, q, audit } from '../db.js';
import { config } from '../config.js';
import { enqueueBackup, enqueueRestore, events, requiredChain } from '../jobs/service.js';
import { serializeServer } from './util.js';

const TOOLS = [
  { name: 'list_servers', description: 'List database servers with backup statistics', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_plans', description: 'List backup plans (schedules, retention, strategy)', inputSchema: { type: 'object', properties: { server_id: { type: 'string' } } } },
  { name: 'list_backups', description: 'List recent backups', inputSchema: { type: 'object', properties: { server_id: { type: 'string' }, database: { type: 'string' }, backup_type: { type: 'string', enum: ['full', 'incremental', 'differential', 'snapshot'] }, limit: { type: 'number' } } } },
  { name: 'run_backup', description: 'Run a backup of a plan now', inputSchema: { type: 'object', required: ['plan_id'], properties: { plan_id: { type: 'string' }, type: { type: 'string', enum: ['full', 'incremental', 'differential', 'snapshot'] }, databases: { type: 'array', items: { type: 'string' } } } } },
  { name: 'restore_backup', description: 'Restore a backup (resolves the incremental/differential chain automatically)', inputSchema: { type: 'object', required: ['snapshot_id'], properties: { snapshot_id: { type: 'string' }, target_server_id: { type: 'string' }, target_database: { type: 'string' }, drop: { type: 'boolean' } } } },
  { name: 'get_job', description: 'Get job status and its last log lines', inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } } } },
  { name: 'list_jobs', description: 'List recent jobs', inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' } } } },
];

function need(req, ab) { if (!req.abilities.includes(ab)) throw new Error('Missing permission: ' + ab); }

async function callTool(req, name, args = {}) {
  const org = req.org.id;
  switch (name) {
    case 'list_servers': return repo.all('servers', { org_id: org }, 'name').map(serializeServer).map(({ id, name: n, type, host, port }) => ({ id, name: n, type, host, port }));
    case 'list_plans': return repo.all('plans', { org_id: org, ...(args.server_id ? { server_id: args.server_id } : {}) }).map(({ id, name: n, server_id, databases, strategy, schedules, retention, enabled }) => ({ id, name: n, server_id, databases, strategy, schedules, retention, enabled }));
    case 'list_backups': {
      const w = ['org_id = ?'], p = [org];
      for (const k of ['server_id', 'backup_type']) if (args[k]) { w.push(`${k} = ?`); p.push(args[k]); }
      if (args.database) { w.push('database_name = ?'); p.push(args.database); }
      return q.all(`SELECT id, server_name, database_name, backup_type, method, status, size, raw_size, created_at, error FROM snapshots WHERE ${w.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...p, Math.min(100, args.limit || 20));
    }
    case 'run_backup': {
      need(req, 'run-backups');
      const plan = repo.get('plans', args.plan_id, { org_id: org });
      if (!plan) throw new Error('Plan not found');
      const dbs = args.databases?.length ? args.databases : plan.databases;
      const jobs = dbs.map((d) => enqueueBackup({ plan, database: d, backupType: args.type || 'full', trigger: 'mcp', userId: req.user.id }));
      events.emit('enqueue'); audit(req, 'mcp.run_backup', plan.id);
      return jobs.map((j) => ({ job_id: j.id, title: j.title }));
    }
    case 'restore_backup': {
      need(req, 'operate-restores');
      const snap = repo.get('snapshots', args.snapshot_id, { org_id: org });
      if (!snap) throw new Error('Backup not found');
      const target = repo.get('servers', args.target_server_id || snap.server_id, { org_id: org });
      if (!target) throw new Error('Target server not found');
      const job = enqueueRestore({ snapshot: snap, targetServer: target, targetDatabase: args.target_database || snap.database_name, options: { drop: args.drop !== false }, userId: req.user.id, orgId: org });
      events.emit('enqueue'); audit(req, 'mcp.restore', snap.id);
      return { job_id: job.id, chain: requiredChain(snap).map((s) => `${s.backup_type} ${s.created_at}`) };
    }
    case 'get_job': {
      const j = repo.get('jobs', args.job_id, { org_id: org });
      if (!j) throw new Error('Job not found');
      return { id: j.id, kind: j.kind, status: j.status, title: j.title, error: j.error, created_at: j.created_at, finished_at: j.finished_at,
        logs: q.all('SELECT level, message, created_at FROM job_logs WHERE job_id = ? ORDER BY id DESC LIMIT 30', j.id).reverse() };
    }
    case 'list_jobs': return q.all(`SELECT id, kind, status, title, error, created_at FROM jobs WHERE org_id = ? ${args.status ? 'AND status = ?' : ''} ORDER BY created_at DESC LIMIT ?`, org, ...(args.status ? [args.status] : []), Math.min(100, args.limit || 20));
    default: throw new Error('Unknown tool ' + name);
  }
}

export function mcpRoutes() {
  const r = express.Router();
  r.get('/', (req, res) => res.status(405).json({ error: 'Use POST (Streamable HTTP, JSON mode)' }));
  r.post('/', async (req, res) => {
    const msgs = Array.isArray(req.body) ? req.body : [req.body];
    const out = [];
    for (const m of msgs) {
      if (m.id === undefined) continue; // notifications
      const reply = (result) => out.push({ jsonrpc: '2.0', id: m.id, result });
      const error = (code, message) => out.push({ jsonrpc: '2.0', id: m.id, error: { code, message } });
      try {
        if (m.method === 'initialize') reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'vaultbase', version: config.version } });
        else if (m.method === 'ping') reply({});
        else if (m.method === 'tools/list') reply({ tools: TOOLS });
        else if (m.method === 'tools/call') {
          try { const data = await callTool(req, m.params?.name, m.params?.arguments); reply({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }); }
          catch (e) { reply({ content: [{ type: 'text', text: e.message }], isError: true }); }
        } else error(-32601, 'Method not found');
      } catch (e) { error(-32603, e.message); }
    }
    if (!out.length) return res.status(202).end();
    res.json(Array.isArray(req.body) ? out : out[0]);
  });
  return r;
}
