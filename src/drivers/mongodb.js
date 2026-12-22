import fs from 'node:fs';
import { run, requireTool, formatCommand } from '../proc.js';
import { splitFlags, tmpDir, rmrf, parseList } from './common.js';
import { maskMongo } from '../backup/filters.js';

const SYSTEM = new Set(['admin', 'local', 'config']);

function uri(conn) {
  if (conn.uri) return conn.uri;
  const auth = conn.username ? `${encodeURIComponent(conn.username)}:${encodeURIComponent(conn.password || '')}@` : '';
  const qs = new URLSearchParams();
  if (conn.username) qs.set('authSource', conn.options?.auth_source || 'admin');
  if (conn.options?.tls) qs.set('tls', 'true');
  qs.set('directConnection', 'true');
  return `mongodb://${auth}${conn.host}:${conn.port || 27017}/?${qs}`;
}

/** Tool config file keeps the connection string (with password) out of argv. */
function withConfig(conn, ctx, fn) {
  const file = ctx.tmp('mongo.yaml');
  fs.writeFileSync(file, `uri: ${JSON.stringify(uri(conn))}\n`, { mode: 0o600 });
  return Promise.resolve(fn(`--config=${file}`)).finally(() => rmrf(file));
}

/** Run a fixed mongosh script. User input only ever travels as JSON in VB_ARGS, never as code. */
async function mongosh(conn, ctx, js, args) {
  const bin = requireTool('mongosh');
  const script = `const __c = connect(process.env.VB_MONGO_URI); const __a = JSON.parse(process.env.VB_ARGS || '{}'); ${js}`;
  const r = await run(bin, ['--nodb', '--quiet', '--eval', script], { env: { VB_MONGO_URI: uri(conn), VB_ARGS: JSON.stringify(args || {}) }, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
  return r.stdout.trim().split('\n').pop();
}
const CHECK_RE = /^\s*([\w$.-]+)\.(countDocuments|estimatedDocumentCount)\s*\(([\s\S]*)\)\s*;?\s*$/;

async function latestOplogTs(conn, ctx) {
  const out = await mongosh(conn, ctx, `const e = __c.getSiblingDB('local').oplog.rs.find().sort({$natural:-1}).limit(1).toArray()[0]; print(e ? JSON.stringify({t:e.ts.t ?? e.ts.getHighBits(), i:e.ts.i ?? e.ts.getLowBits()}) : 'null')`);
  const ts = JSON.parse(out);
  if (!ts) throw new Error('No oplog found: native MongoDB incrementals need a replica set (even a single-node one). Use the delta strategy.');
  return ts;
}

export default {
  async test(conn, ctx) {
    return { version: 'MongoDB ' + (await mongosh(conn, ctx, 'print(__c.version())')) };
  },
  async listDatabases(conn, ctx) {
    const out = await mongosh(conn, ctx, 'print(JSON.stringify(__c.adminCommand({listDatabases:1, nameOnly:true}).databases.map(d => d.name)))');
    return JSON.parse(out).filter((d) => !SYSTEM.has(d));
  },
  async listTables(conn, db, ctx) {
    return JSON.parse(await mongosh(conn, ctx, `print(JSON.stringify(__c.getSiblingDB(${JSON.stringify(db)}).getCollectionNames()))`));
  },
  /** Drill checks: only "<collection>.countDocuments(<JSON filter>)" or ".estimatedDocumentCount()". */
  async query(conn, db, statement, ctx) {
    const m = CHECK_RE.exec(statement);
    if (!m) throw new Error('MongoDB checks use the form  orders.countDocuments({"status": "paid"})  or  orders.estimatedDocumentCount()');
    let filter = {};
    if (m[3].trim()) { try { filter = JSON.parse(m[3]); } catch { throw new Error('The countDocuments filter must be JSON (quote the keys)'); } }
    const out = await mongosh(conn, ctx, "const c = __c.getSiblingDB(__a.db).getCollection(__a.coll); print(JSON.stringify(__a.fn === 'countDocuments' ? c.countDocuments(__a.filter) : c.estimatedDocumentCount()))",
      { db, coll: m[1], fn: m[2], filter });
    return { columns: ['result'], rows: [[JSON.parse(out)]] };
  },
  async rowCounts(conn, db, ctx) {
    const out = await mongosh(conn, ctx, "const d = __c.getSiblingDB(__a.db); print(JSON.stringify(d.getCollectionNames().slice(0, 200).map(n => ({ name: n, rows: d.getCollection(n).countDocuments({}) }))))", { db });
    return JSON.parse(out);
  },
  async dropDatabase(conn, db, ctx) { await mongosh(conn, ctx, "print(JSON.stringify(__c.getSiblingDB(__a.db).dropDatabase()))", { db }); },
  async mask(conn, db, rules, ctx) {
    for (const r of rules) {
      const m = maskMongo(r);
      ctx.log('info', `Masking ${r.table}.${r.column} (${r.method})`);
      await mongosh(conn, ctx, "const r = __c.getSiblingDB(__a.db).getCollection(__a.collection).updateMany(__a.filter, __a.update); print(JSON.stringify(r.modifiedCount))", { db, ...m });
    }
  },
  /** Restore some collections, replacing them or side by side as <name><suffix>. */
  async restoreSelected(conn, db, file, ctx, opts) {
    const src = opts.source_database || db;
    const cols = parseList(opts.tables); const suffix = opts.rename_suffix || '';
    const args = ['--archive', '--drop', ...cols.map((c) => `--nsInclude=${src}.${c}`)];
    if (suffix || src !== db) for (const c of cols) args.push(`--nsFrom=${src}.${c}`, `--nsTo=${db}.${c}${suffix}`);
    ctx.log('info', `Restoring ${cols.length} collection(s)${suffix ? ` as <name>${suffix}` : ''}: ${cols.join(', ')}`);
    await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, ...args], { inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
  },
  ext: () => '.archive',
  async preview(conn, db, opts) { return formatCommand('mongodump', ['--config=<tmp>', '--archive', `--db=${db}`, ...splitFlags(opts.extra_flags)]); },
  async dump(conn, db, out, ctx, opts) {
    await withConfig(conn, ctx, (cfg) => run(requireTool('mongodump'), [cfg, '--archive', `--db=${db}`, ...splitFlags(opts.extra_flags)], { stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
    return { format: 'mongo-archive' };
  },
  async restore(conn, db, file, ctx, opts) {
    const src = opts.source_database || db;
    const args = ['--archive', `--nsInclude=${src}.*`, `--nsFrom=${src}.*`, `--nsTo=${db}.*`];
    if (opts.drop !== false) args.push('--drop');
    if (opts.preserve_uuid) args.push('--preserveUUID');
    if (opts.parallel) args.push('--numParallelCollections=4');
    await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, ...args], { inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
  },
  native: {
    requiresSameName: true,
    pitr: true,
    async full(conn, db, out, ctx, opts) {
      const ts = await latestOplogTs(conn, ctx);
      ctx.log('info', `Oplog position recorded: ${ts.t}:${ts.i}`);
      const meta = await this.parent.dump(conn, db, out, ctx, opts);
      return { ...meta, oplog: ts, pitr_from: ts.t * 1000, pitr_to: ts.t * 1000 };
    },
    async increment(conn, db, { kind, parentMeta, baseMeta }, out, ctx) {
      const from = (kind === 'differential' ? baseMeta : parentMeta)?.oplog;
      if (!from) throw new Error('Reference backup has no oplog position');
      const to = await latestOplogTs(conn, ctx);
      const esc = db.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Batched writes and transactions are logged as applyOps commands on admin.$cmd: keep those touching this database too.
      const nsRe = { $regex: `^${esc}\\.` };
      const query = JSON.stringify({ ts: { $gt: { $timestamp: from }, $lte: { $timestamp: to } }, $or: [{ ns: nsRe }, { ns: 'admin.$cmd', 'o.applyOps.ns': nsRe }] });
      ctx.log('info', `Dumping oplog ${from.t}:${from.i} → ${to.t}:${to.i}`);
      await withConfig(conn, ctx, (cfg) => run(requireTool('mongodump'), [cfg, '--db=local', '--collection=oplog.rs', `--query=${query}`, '--out=-'], { stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
      return { format: 'mongo-oplog', oplog: to, from, pitr_from: from.t * 1000, pitr_to: to.t * 1000 };
    },
    async restoreChain(conn, db, items, ctx, opts) {
      const [full, ...incs] = items;
      // Oplog entries name collections by UUID: the base must keep the original UUIDs or the replay matches nothing.
      await this.parent.restore(conn, db, full.file, ctx, { ...opts, drop: true, preserve_uuid: incs.length > 0 });
      for (const [i, it] of incs.entries()) {
        const empty = tmpDir(ctx, 'oplogdir');
        const limit = opts.stop_at && i === incs.length - 1 ? [`--oplogLimit=${Math.floor(Number(opts.stop_at) / 1000)}:0`] : [];
        ctx.log('info', limit.length ? `Replaying oplog slice up to ${new Date(Number(opts.stop_at)).toISOString()} (point-in-time stop)` : `Replaying oplog slice up to ${it.meta.oplog?.t}:${it.meta.oplog?.i}`);
        try {
          await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, '--oplogReplay', `--oplogFile=${it.file}`, ...limit, empty], { log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
        } finally { rmrf(empty); }
      }
    },
  },
  async snapshot(conn, db, out, ctx) {
    ctx.log('info', 'Instance-wide point-in-time snapshot (mongodump --oplog)');
    await withConfig(conn, ctx, (cfg) => run(requireTool('mongodump'), [cfg, '--archive', '--oplog'], { stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
    return { format: 'mongo-archive', scope: 'instance', ext: '.archive' };
  },
  async restoreSnapshot(conn, db, file, ctx, opts, meta) {
    if (opts.full_instance) {
      await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, '--archive', '--oplogReplay', ...(opts.drop !== false ? ['--drop'] : [])], { inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
      return;
    }
    return this.restore(conn, db, file, ctx, { ...opts, source_database: opts.source_database || db }, meta);
  },
};
