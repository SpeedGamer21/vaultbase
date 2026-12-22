// Prometheus text exposition. Auth: METRICS_TOKEN (every organization) or a user API token (its organization).
import crypto from 'node:crypto';
import { config } from '../config.js';
import { repo, q } from '../db.js';
import { sha256 } from '../crypto.js';

const esc = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const labels = (o) => '{' + Object.entries(o).map(([k, v]) => `${k}="${esc(v)}"`).join(',') + '}';
const secs = (iso) => (iso ? Math.round(Date.parse(iso) / 1000) : 0);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Organizations the request may read metrics for, or null when unauthorized. */
export function metricsScope(authHeader) {
  const tok = String(authHeader || '').replace(/^Bearer\s+/i, '');
  if (!tok) return null;
  if (config.metricsToken && same(tok, config.metricsToken)) return repo.all('organizations').map((o) => o.id);
  const t = repo.find('api_tokens', { token_hash: sha256(tok) });
  if (!t || (t.expires_at && Date.parse(t.expires_at) < Date.now())) return null;
  return [t.org_id];
}

export function renderMetrics(orgIds) {
  const out = [];
  const fam = (name, type, help, rows) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [l, v] of rows) out.push(`${name}${labels(l)} ${Number.isFinite(Number(v)) ? Number(v) : 0}`);
  };
  const orgName = new Map(repo.all('organizations').map((o) => [o.id, o.name]));
  const inOrg = `(${orgIds.map(() => '?').join(',') || 'NULL'})`;

  fam('vaultbase_info', 'gauge', 'Vaultbase version.', [[{ version: config.version }, 1]]);

  // Last finished backup per plan / database / type.
  const last = q.all(`SELECT s.org_id, s.plan_id, p.name plan, s.server_name, s.database_name, s.backup_type, s.status, s.size, s.raw_size, s.duration_ms, s.completed_at
    FROM snapshots s LEFT JOIN plans p ON p.id = s.plan_id
    WHERE s.org_id IN ${inOrg} AND s.status IN ('completed','failed') AND s.created_at = (
      SELECT MAX(created_at) FROM snapshots x WHERE x.plan_id IS s.plan_id AND x.database_name = s.database_name AND x.backup_type = s.backup_type AND x.status IN ('completed','failed'))`, ...orgIds);
  const lastOk = q.all(`SELECT org_id, plan_id, server_name, database_name, backup_type, MAX(completed_at) t FROM snapshots
    WHERE org_id IN ${inOrg} AND status = 'completed' GROUP BY org_id, plan_id, server_name, database_name, backup_type`, ...orgIds);
  const key = (r) => ({ org: orgName.get(r.org_id) || r.org_id, plan: r.plan || r.plan_id || '', server: r.server_name || '', database: r.database_name || '', type: r.backup_type });
  const planNames = new Map(repo.all('plans').map((p) => [p.id, p.name]));
  fam('vaultbase_backup_last_success_timestamp_seconds', 'gauge', 'Unix time of the last completed backup.', lastOk.map((r) => [key({ ...r, plan: planNames.get(r.plan_id) }), secs(r.t)]));
  fam('vaultbase_backup_last_status', 'gauge', 'Outcome of the most recent backup: 1 completed, 0 failed.', last.map((r) => [key(r), r.status === 'completed' ? 1 : 0]));
  fam('vaultbase_backup_last_size_bytes', 'gauge', 'Stored size of the most recent completed backup.', last.filter((r) => r.status === 'completed').map((r) => [key(r), r.size]));
  fam('vaultbase_backup_last_raw_size_bytes', 'gauge', 'Dump size of the most recent completed backup, before delta and compression.', last.filter((r) => r.status === 'completed').map((r) => [key(r), r.raw_size]));
  fam('vaultbase_backup_last_duration_seconds', 'gauge', 'Duration of the most recent completed backup.', last.filter((r) => r.status === 'completed').map((r) => [key(r), (r.duration_ms || 0) / 1000]));

  const since = new Date(Date.now() - 86400000).toISOString();
  const outcomes = q.all(`SELECT org_id, status, COUNT(*) n FROM jobs WHERE org_id IN ${inOrg} AND kind = 'backup' AND finished_at > ? AND status IN ('completed','failed') GROUP BY org_id, status`, ...orgIds, since);
  fam('vaultbase_backups_last_24h', 'gauge', 'Backups finished in the last 24 hours by outcome.', outcomes.map((r) => [{ org: orgName.get(r.org_id), status: r.status }, r.n]));

  const stored = q.all(`SELECT org_id, backup_type, COUNT(*) n, COALESCE(SUM(size),0) b FROM snapshots WHERE org_id IN ${inOrg} AND status = 'completed' GROUP BY org_id, backup_type`, ...orgIds);
  fam('vaultbase_backups_stored', 'gauge', 'Restore points currently kept.', stored.map((r) => [{ org: orgName.get(r.org_id), type: r.backup_type }, r.n]));
  fam('vaultbase_backups_stored_bytes', 'gauge', 'Bytes of the restore points currently kept.', stored.map((r) => [{ org: orgName.get(r.org_id), type: r.backup_type }, r.b]));
  fam('vaultbase_backup_files_missing', 'gauge', 'Backups whose file is missing from every volume.',
    q.all(`SELECT org_id, COUNT(*) n FROM snapshots WHERE org_id IN ${inOrg} AND file_missing = 1 GROUP BY org_id`, ...orgIds).map((r) => [{ org: orgName.get(r.org_id) }, r.n]));

  const vols = q.all(`SELECT v.org_id, v.name, v.type, v.storage_limit, COALESCE(SUM(CASE WHEN c.status = 'uploaded' THEN s.size END),0) b
    FROM volumes v LEFT JOIN snapshot_copies c ON c.volume_id = v.id LEFT JOIN snapshots s ON s.id = c.snapshot_id WHERE v.org_id IN ${inOrg} GROUP BY v.id`, ...orgIds);
  fam('vaultbase_volume_used_bytes', 'gauge', 'Bytes of backup copies on a storage volume.', vols.map((r) => [{ org: orgName.get(r.org_id), volume: r.name, type: r.type }, r.b]));
  fam('vaultbase_volume_limit_bytes', 'gauge', 'Configured storage limit of a volume (0 = unlimited).', vols.map((r) => [{ org: orgName.get(r.org_id), volume: r.name, type: r.type }, r.storage_limit || 0]));

  const jobs = q.all(`SELECT org_id, kind, status, COUNT(*) n FROM jobs WHERE (org_id IN ${inOrg}) AND status IN ('queued','running') GROUP BY org_id, kind, status`, ...orgIds);
  fam('vaultbase_jobs', 'gauge', 'Queued and running jobs.', jobs.map((r) => [{ org: orgName.get(r.org_id), kind: r.kind, status: r.status }, r.n]));

  const agents = q.all(`SELECT org_id, COUNT(*) n, SUM(last_seen_at > ?) online FROM agents WHERE org_id IN ${inOrg} GROUP BY org_id`, new Date(Date.now() - 90000).toISOString(), ...orgIds);
  fam('vaultbase_agents', 'gauge', 'Registered remote agents.', agents.map((r) => [{ org: orgName.get(r.org_id) }, r.n]));
  fam('vaultbase_agents_online', 'gauge', 'Agents seen in the last 90 seconds.', agents.map((r) => [{ org: orgName.get(r.org_id) }, r.online || 0]));

  const drills = q.all(`SELECT org_id, name, last_status, last_run_at FROM drills WHERE org_id IN ${inOrg}`, ...orgIds);
  fam('vaultbase_drill_last_run_timestamp_seconds', 'gauge', 'Unix time of the last restore drill.', drills.filter((d) => d.last_run_at).map((d) => [{ org: orgName.get(d.org_id), drill: d.name }, secs(d.last_run_at)]));
  fam('vaultbase_drill_last_passed', 'gauge', 'Outcome of the last restore drill: 1 passed, 0 failed.', drills.filter((d) => d.last_status).map((d) => [{ org: orgName.get(d.org_id), drill: d.name }, d.last_status === 'passed' ? 1 : 0]));
  return out.join('\n') + '\n';
}
