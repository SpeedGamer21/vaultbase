import fs from 'node:fs';
import path from 'node:path';
import { run, which, requireTool, formatCommand } from '../proc.js';
import { splitFlags, parseList, includedTables, sniffingWriter, parseTsv, tmpDir, rmrf, readOnlySql } from './common.js';
import { cutBinlogSql, filterMysqlDump, maskSql } from '../backup/filters.js';

const SYSTEM_DBS = new Set(['information_schema', 'performance_schema', 'sys', 'mysql']);
const flavorCache = new Map();

function tools(conn) {
  const maria = conn.type === 'mariadb';
  const pick = (...n) => n.map((x) => which(x)).find(Boolean);
  const client = maria ? pick('mariadb', 'mysql') : pick('mysql', 'mariadb');
  const dump = maria ? pick('mariadb-dump', 'mysqldump') : pick('mysqldump', 'mariadb-dump');
  const binlog = maria ? pick('mariadb-binlog', 'mysqlbinlog') : pick('mysqlbinlog', 'mariadb-binlog');
  if (!client || !dump) requireTool(maria ? 'mariadb-dump' : 'mysqldump');
  return { client, dump, binlog };
}

async function clientFlavor(bin) {
  if (flavorCache.has(bin)) return flavorCache.get(bin);
  const r = await run(bin, ['--version']).catch(() => ({ stdout: '' }));
  const v = { maria: /mariadb/i.test(r.stdout), version: (r.stdout.match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number) };
  flavorCache.set(bin, v);
  return v;
}

async function base(conn, bin) {
  const f = await clientFlavor(bin);
  const a = ['-h', conn.host, '-P', String(conn.port || 3306)];
  if (conn.username) a.push('-u', conn.username);
  if (f.maria) a.push(conn.options?.ssl ? '--ssl' : '--skip-ssl');
  else a.push(`--ssl-mode=${conn.options?.ssl ? 'REQUIRED' : 'DISABLED'}`);
  return a;
}
const env = (conn) => ({ MYSQL_PWD: conn.password || '' });
const q = (s) => '`' + String(s).replace(/`/g, '``') + '`';

async function sql(conn, ctx, statement, db, extra = []) {
  const { client } = tools(conn);
  const args = [...(await base(conn, client)), '--batch', ...extra, '-e', statement];
  if (db) args.push(db);
  return run(client, args, { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
}

async function dumpArgs(conn, db, opts, extra = []) {
  const { dump } = tools(conn);
  const f = await clientFlavor(dump);
  const args = [...(await base(conn, dump)), '--single-transaction', '--routines', '--triggers', '--events', '--add-drop-table', '--hex-blob', '--quote-names', '--default-character-set=utf8mb4'];
  if (!f.maria && conn.type === 'mariadb') args.push('--column-statistics=0');
  for (const t of parseList(opts.exclude_tables)) args.push(`--ignore-table=${db}.${t}`);
  args.push(...extra, ...splitFlags(opts.extra_flags), db);
  // mysqldump <db> <table>…: only these tables (and their triggers). A missing table fails the backup.
  const only = includedTables(opts, db);
  if (only) {
    const bad = only.find((t) => t.startsWith('-'));
    if (bad) throw new Error(`Table "${bad}" starts with "-" and cannot be passed to mysqldump: back up the whole database instead`);
    args.push(...only);
  }
  return { bin: dump, args, flavor: f };
}

async function binlogCoordsFlag(conn) {
  const { dump } = tools(conn);
  const f = await clientFlavor(dump);
  const [M, m, p] = f.version;
  const newer = !f.maria && (M > 8 || (M === 8 && (m > 0 || p >= 26)));
  return newer ? '--source-data=2' : '--master-data=2';
}

const COORDS = /(?:MASTER|SOURCE)_LOG_FILE\s*=\s*'([^']+)'\s*,\s*(?:MASTER|SOURCE)_LOG_POS\s*=\s*(\d+)/;

async function binaryLogs(conn, ctx) {
  const r = await sql(conn, ctx, 'SHOW BINARY LOGS', null, ['-N']);
  return r.stdout.split('\n').filter(Boolean).map((l) => l.split('\t')[0]);
}

export default {
  async test(conn, ctx) {
    const r = await sql(conn, ctx, 'SELECT VERSION()', null, ['-N']);
    return { version: r.stdout.trim() };
  },
  async listDatabases(conn, ctx) {
    const r = await sql(conn, ctx, 'SHOW DATABASES', null, ['-N']);
    return r.stdout.split('\n').map((s) => s.trim()).filter((d) => d && !SYSTEM_DBS.has(d));
  },
  async listTables(conn, db, ctx) {
    const r = await sql(conn, ctx, 'SHOW TABLES', db, ['-N']);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  ext: () => '.sql',
  async preview(conn, db, opts) {
    const { bin, args } = await dumpArgs(conn, db, opts);
    return formatCommand(bin, args, [conn.password]);
  },
  async dump(conn, db, out, ctx, opts) {
    const { bin, args } = await dumpArgs(conn, db, opts);
    await run(bin, args, { env: env(conn), stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    return { format: 'sql' };
  },
  async restore(conn, db, file, ctx, opts) {
    if (opts.drop !== false) {
      ctx.log('info', `Dropping and recreating database ${db}`);
      await sql(conn, ctx, `DROP DATABASE IF EXISTS ${q(db)}; CREATE DATABASE ${q(db)}`);
    } else await sql(conn, ctx, `CREATE DATABASE IF NOT EXISTS ${q(db)}`);
    const { client } = tools(conn);
    await run(client, [...(await base(conn, client)), '--default-character-set=utf8mb4', db], { env: env(conn), inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
  },
  async query(conn, db, statement, ctx) {
    const r = await sql(conn, ctx, statement, db);
    return parseTsv(r.stdout);
  },
  async exec(conn, db, statement, ctx) { await sql(conn, ctx, statement, db); },
  async dropDatabase(conn, db, ctx) { await sql(conn, ctx, `DROP DATABASE IF EXISTS ${q(db)}`); },
  async rowCounts(conn, db, ctx) {
    const tables = (await this.listTables(conn, db, ctx)).slice(0, 200);
    if (!tables.length) return [];
    const r = await sql(conn, ctx, tables.map((t) => `SELECT '${t.replace(/'/g, "''")}', COUNT(*) FROM ${q(t)}`).join(' UNION ALL '), db, ['-N']);
    return r.stdout.split('\n').filter(Boolean).map((l) => { const [name, n] = l.split('\t'); return { name, rows: Number(n) }; });
  },
  async mask(conn, db, rules, ctx) {
    for (const r of rules) { ctx.log('info', `Masking ${r.table}.${r.column} (${r.method})`); await sql(conn, ctx, maskSql('mysql', r), db); }
  },
  /** Restore only some tables from a logical dump into an existing database (never drops it). */
  async restoreSelected(conn, db, file, ctx, opts) {
    const tables = parseList(opts.tables);
    const out = ctx.tmp('selected.sql');
    try {
      const r = await filterMysqlDump(file, out, tables, opts.rename_suffix || '');
      if (!r.found.length) throw new Error(`None of the tables were found in the backup: ${tables.join(', ')}`);
      if (r.missing.length) ctx.log('warn', `Not in the backup (skipped): ${r.missing.join(', ')}`);
      ctx.log('info', `Restoring ${r.found.length} table(s)${opts.rename_suffix ? ` as <name>${opts.rename_suffix}` : ''}: ${r.found.join(', ')}`);
      await this.restore(conn, db, out, ctx, { ...opts, drop: false });
    } finally { rmrf(out); }
  },

  // ---- Native strategy: full dump with binlog coordinates + binlog slices ----
  native: {
    requiresSameName: true,
    pitr: true,
    async full(conn, db, out, ctx, opts) {
      const startedAt = Date.now();
      const flag = await binlogCoordsFlag(conn);
      const { bin, args } = await dumpArgs(conn, db, opts, [flag]);
      let coords = null, buf = '';
      const w = sniffingWriter(out, (d) => { if (!coords) { buf += d.toString('latin1'); const m = buf.match(COORDS); if (m) coords = { file: m[1], pos: Number(m[2]) }; } });
      await run(bin, args, { env: env(conn), stdout: w, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      if (!coords) throw new Error('Binary logging is not enabled (log_bin=OFF) or the user lacks RELOAD/REPLICATION CLIENT: native incrementals unavailable. Use the delta strategy.');
      ctx.log('info', `Binlog position recorded: ${coords.file}:${coords.pos}`);
      return { format: 'sql', binlog: coords, pitr_from: startedAt, pitr_to: startedAt };
    },
    async increment(conn, db, { kind, parentMeta, baseMeta }, out, ctx) {
      const { binlog } = tools(conn);
      if (!binlog) requireTool('mysqlbinlog');
      const start = (kind === 'differential' ? baseMeta : parentMeta)?.binlog;
      if (!start) throw new Error('Parent backup has no binlog coordinates');
      const ref = kind === 'differential' ? baseMeta : parentMeta;
      const cutoff = Date.now(); // everything committed before the flush is in the slice
      await sql(conn, ctx, 'FLUSH BINARY LOGS');
      const logs = await binaryLogs(conn, ctx);
      const i = logs.indexOf(start.file);
      if (i < 0) throw new Error(`Binary log ${start.file} was purged from the server: take a new full backup`);
      const files = logs.slice(i, logs.length - 1);
      const end = { file: logs[logs.length - 1], pos: 4 };
      const f = await clientFlavor(binlog);
      const args = ['--read-from-remote-server', '-h', conn.host, '-P', String(conn.port || 3306), '-u', conn.username,
        `--start-position=${start.pos}`, `--database=${db}`, ...(f.maria ? [] : ['--skip-gtids']), ...files];
      ctx.log('info', `Reading ${files.length} binary log file(s) from ${start.file}:${start.pos} to ${end.file}`);
      // TZ=UTC: event headers are then printed in UTC, which point-in-time restores rely on.
      await run(binlog, args, { env: { ...env(conn), TZ: 'UTC' }, stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      return { format: 'binlog-sql', binlog: end, from: start, files, tz: 'UTC', pitr_from: ref?.pitr_to ?? null, pitr_to: cutoff };
    },
    async restoreChain(conn, db, items, ctx, opts) {
      const [full, ...incs] = items;
      await this.parent.restore(conn, db, full.file, ctx, opts);
      const { client } = tools(conn);
      for (const [i, it] of incs.entries()) {
        let file = it.file;
        if (opts.stop_at && i === incs.length - 1) {
          file = ctx.tmp('binlog-cut.sql');
          const r = await cutBinlogSql(it.file, file, Number(opts.stop_at));
          ctx.log('info', `Point-in-time stop at ${new Date(Number(opts.stop_at)).toISOString()}: replaying ${r.kept} of ${r.events} events of the last slice`);
        }
        ctx.log('info', `Replaying binlog slice ${it.meta.from?.file}…${it.meta.binlog?.file} (${it.backup_type})`);
        await run(client, [...(await base(conn, client)), '--binary-mode', db], { env: env(conn), inputFile: file, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
        if (file !== it.file) rmrf(file);
      }
    },
  },

  async snapshot(conn, db, out, ctx, opts) {
    const physical = conn.type === 'mariadb' ? which('mariadb-backup') || which('mariabackup') : which('xtrabackup');
    if (conn.options?.datadir && physical) {
      ctx.log('info', 'Physical hot snapshot with ' + path.basename(physical));
      const args = ['--backup', '--stream=xbstream', `--datadir=${conn.options.datadir}`, `--target-dir=${tmpDir(ctx, 'xb')}`,
        '-H', conn.host, '-P', String(conn.port || 3306), '-u', conn.username, `--password=${conn.password || ''}`];
      await run(physical, args, { stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      return { format: 'physical', tool: path.basename(physical), scope: 'instance', ext: '.xbstream' };
    }
    ctx.log('info', 'Consistent logical snapshot (single transaction + binlog coordinates when available)');
    const { bin, args } = await dumpArgs(conn, db, opts, []);
    await run(bin, args, { env: env(conn), stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    return { format: 'sql', ext: '.sql' };
  },
  async restoreSnapshot(conn, db, file, ctx, opts, meta) {
    if (meta.format !== 'physical') return this.restore(conn, db, file, ctx, opts);
    const target = opts.target_data_dir;
    if (!target) throw new Error('Physical snapshot restore needs "target_data_dir" (an empty directory on the worker/agent host).');
    const xbstream = requireTool('xbstream', 'mbstream');
    const tool = requireTool(meta.tool === 'xtrabackup' ? 'xtrabackup' : 'mariadb-backup', 'mariabackup');
    fs.mkdirSync(target, { recursive: true });
    await run(xbstream, ['-x', '-C', target], { inputFile: file, log: ctx.log, signal: ctx.signal });
    await run(tool, ['--prepare', `--target-dir=${target}`], { log: ctx.log, signal: ctx.signal });
    ctx.log('info', `Prepared physical snapshot in ${target}. Stop mysqld, then use --copy-back or point datadir at it.`);
  },
};
export { rmrf };
