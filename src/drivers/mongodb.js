import fs from 'node:fs';
import { run, requireTool, formatCommand } from '../proc.js';
import { splitFlags, tmpDir, rmrf } from './common.js';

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

async function mongosh(conn, ctx, js) {
  const bin = requireTool('mongosh');
  const script = `const __c = connect(process.env.VB_MONGO_URI); ${js}`;
  const r = await run(bin, ['--nodb', '--quiet', '--eval', script], { env: { VB_MONGO_URI: uri(conn) }, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
  return r.stdout.trim().split('\n').pop();
}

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
    if (opts.parallel) args.push('--numParallelCollections=4');
    await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, ...args], { inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
  },
  native: {
    requiresSameName: true,
    async full(conn, db, out, ctx, opts) {
      const ts = await latestOplogTs(conn, ctx);
      ctx.log('info', `Oplog position recorded: ${ts.t}:${ts.i}`);
      const meta = await this.parent.dump(conn, db, out, ctx, opts);
      return { ...meta, oplog: ts };
    },
    async increment(conn, db, { kind, parentMeta, baseMeta }, out, ctx) {
      const from = (kind === 'differential' ? baseMeta : parentMeta)?.oplog;
      if (!from) throw new Error('Reference backup has no oplog position');
      const to = await latestOplogTs(conn, ctx);
      const esc = db.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const query = JSON.stringify({ ts: { $gt: { $timestamp: from }, $lte: { $timestamp: to } }, ns: { $regex: `^${esc}\\.` } });
      ctx.log('info', `Dumping oplog ${from.t}:${from.i} → ${to.t}:${to.i}`);
      await withConfig(conn, ctx, (cfg) => run(requireTool('mongodump'), [cfg, '--db=local', '--collection=oplog.rs', `--query=${query}`, '--out=-'], { stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
      return { format: 'mongo-oplog', oplog: to, from };
    },
    async restoreChain(conn, db, items, ctx, opts) {
      const [full, ...incs] = items;
      await this.parent.restore(conn, db, full.file, ctx, opts);
      for (const it of incs) {
        const empty = tmpDir(ctx, 'oplogdir');
        ctx.log('info', `Replaying oplog slice up to ${it.meta.oplog?.t}:${it.meta.oplog?.i}`);
        try {
          await withConfig(conn, ctx, (cfg) => run(requireTool('mongorestore'), [cfg, '--oplogReplay', `--oplogFile=${it.file}`, empty], { log: ctx.log, signal: ctx.signal, mask: [conn.password] }));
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
