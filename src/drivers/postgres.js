import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { run, which, formatCommand } from '../proc.js';
import { splitFlags, parseList, includedTables, parseCsv, tarDirInto, untar, tmpDir, rmrf } from './common.js';
import { parseTocLine, splitTocSql, selectTocEntries, renamePgSqlFile, maskSql } from '../backup/filters.js';

const isWin = process.platform === 'win32';
const versionCache = new Map();

/** Locate a PostgreSQL client binary, preferring the newest installed major version. */
function pgBin(name) {
  const patterns = (process.env.PG_BIN_DIRS || '').split(path.delimiter).filter(Boolean);
  patterns.push('/usr/lib/postgresql/{v}/bin', '/usr/libexec/postgresql{v}', '/opt/postgresql/{v}/bin', 'C:/Program Files/PostgreSQL/{v}/bin');
  for (let v = 19; v >= 12; v--) {
    for (const p of patterns) {
      const f = path.join(p.replace('{v}', v), name + (isWin ? '.exe' : ''));
      if (fs.existsSync(f)) return f;
    }
  }
  const w = which(name);
  if (!w) throw new Error(`${name} not found. Install postgresql-client or set PG_BIN_DIRS.`);
  return w;
}
async function binMajor(bin) {
  if (versionCache.has(bin)) return versionCache.get(bin);
  const r = await run(bin, ['--version']).catch(() => ({ stdout: '' }));
  const v = Number((r.stdout.match(/(\d+)(?:\.\d+)?/) || [])[1] || 0);
  versionCache.set(bin, v); return v;
}

const conArgs = (conn) => ['-h', conn.host, '-p', String(conn.port || 5432), '-U', conn.username || 'postgres'];
const env = (conn) => ({ PGPASSWORD: conn.password || '', PGSSLMODE: conn.options?.sslmode || 'prefer', PGCONNECT_TIMEOUT: '15', PGAPPNAME: 'vaultbase' });
const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const maint = (conn) => conn.options?.maintenance_db || 'postgres';
function isPgDump(file) {
  const head = Buffer.alloc(5); const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head, 0, 5, 0); } finally { fs.closeSync(fd); }
  return head.toString() === 'PGDMP';
}

async function psql(conn, ctx, sql, db, extra = []) {
  return run(pgBin('psql'), [...conArgs(conn), '-d', db || maint(conn), '-v', 'ON_ERROR_STOP=1', ...extra, '-c', sql],
    { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
}

/** "schema.table" (as listTables returns it) → "schema"."table", matched literally by pg_dump -t. */
export function pgTablePattern(name) {
  const qq = (s) => '"' + s.replace(/"/g, '""') + '"';
  const dot = name.indexOf('.');
  return dot > 0 ? `${qq(name.slice(0, dot))}.${qq(name.slice(dot + 1))}` : qq(name);
}

async function dumpArgs(conn, db, opts) {
  const bin = pgBin('pg_dump');
  const major = await binMajor(bin);
  const args = [...conArgs(conn), '-d', db, '-Fc', '-Z0', '--no-owner', '--no-privileges', '--quote-all-identifiers'];
  for (const t of parseList(opts.exclude_tables)) args.push(major >= 16 ? `--exclude-table-and-children=${t}` : `--exclude-table=${t}`);
  // Only these tables. Quoted so each name matches literally (no pattern characters); --strict-names fails the
  // backup when one no longer exists instead of silently skipping it.
  const only = includedTables(opts, db);
  if (only) {
    for (const t of only) args.push(`--table=${pgTablePattern(t)}`);
    args.push('--strict-names');
  }
  args.push(...splitFlags(opts.extra_flags));
  return { bin, args };
}

async function basebackup(conn, ctx, dir, incrementalManifest) {
  const bin = pgBin('pg_basebackup');
  const args = [...conArgs(conn), '-D', dir, '-Fp', '-X', 'fetch', '--checkpoint=fast', '--no-password'];
  if (incrementalManifest) {
    if ((await binMajor(bin)) < 17) throw new Error('Native PostgreSQL incrementals need pg_basebackup 17+ (and a PostgreSQL 17+ server with summarize_wal = on)');
    args.push(`--incremental=${incrementalManifest}`);
  }
  await run(bin, args, { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
  const manifest = path.join(dir, 'backup_manifest');
  return fs.existsSync(manifest) ? zlib.gzipSync(fs.readFileSync(manifest)).toString('base64') : null;
}

export default {
  async test(conn, ctx) {
    const r = await psql(conn, ctx, 'SHOW server_version', null, ['-At']);
    return { version: 'PostgreSQL ' + r.stdout.trim() };
  },
  async listDatabases(conn, ctx) {
    const r = await psql(conn, ctx, 'SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY 1', null, ['-At']);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  async listTables(conn, db, ctx) {
    const r = await psql(conn, ctx, "SELECT table_schema || '.' || table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1", db, ['-At']);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  ext: () => '.dump',
  async preview(conn, db, opts) { const { bin, args } = await dumpArgs(conn, db, opts); return formatCommand(bin, args); },
  async dump(conn, db, out, ctx, opts) {
    const { bin, args } = await dumpArgs(conn, db, opts);
    await run(bin, args, { env: env(conn), stdout: out, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    return { format: 'pg-custom' };
  },
  async ensureDatabase(conn, db, ctx, drop) {
    if (drop) {
      ctx.log('info', `Dropping and recreating database ${db}`);
      await this.dropDatabase(conn, db, ctx);
      await psql(conn, ctx, `CREATE DATABASE ${qi(db)}`);
    } else {
      const ex = await psql(conn, ctx, `SELECT 1 FROM pg_database WHERE datname = '${db.replace(/'/g, "''")}'`, null, ['-At']);
      if (!ex.stdout.trim()) await psql(conn, ctx, `CREATE DATABASE ${qi(db)}`);
    }
  },
  async dropDatabase(conn, db, ctx) {
    await psql(conn, ctx, `DROP DATABASE IF EXISTS ${qi(db)} WITH (FORCE)`).catch(() => psql(conn, ctx, `DROP DATABASE IF EXISTS ${qi(db)}`));
  },
  async restore(conn, db, file, ctx, opts) {
    await this.ensureDatabase(conn, db, ctx, opts.drop !== false);
    if (isPgDump(file)) {
      const args = [...conArgs(conn), '-d', db, '--no-owner', '--no-privileges', '--exit-on-error'];
      if (opts.drop === false) args.push('--clean', '--if-exists');
      if (opts.parallel) args.push('--jobs=4');
      args.push(file);
      await run(pgBin('pg_restore'), args, { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    } else {
      await run(pgBin('psql'), [...conArgs(conn), '-d', db, '-v', 'ON_ERROR_STOP=1', '-q', '-f', file], { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    }
    if (opts.owner_user) {
      ctx.log('info', `Transferring ownership to ${opts.owner_user}`);
      await psql(conn, ctx, `ALTER DATABASE ${qi(db)} OWNER TO ${qi(opts.owner_user)}`);
      await psql(conn, ctx, `REASSIGN OWNED BY CURRENT_USER TO ${qi(opts.owner_user)}`, db);
    }
  },
  async query(conn, db, sql, ctx) {
    const r = await psql(conn, ctx, sql, db, ['--csv']);
    return parseCsv(r.stdout);
  },
  async exec(conn, db, sql, ctx) { await psql(conn, ctx, sql, db); },
  async rowCounts(conn, db, ctx) {
    const tables = (await this.listTables(conn, db, ctx)).slice(0, 200);
    if (!tables.length) return [];
    const ident = (t) => t.split('.').map(qi).join('.');
    const r = await psql(conn, ctx, tables.map((t) => `SELECT '${t.replace(/'/g, "''")}', COUNT(*) FROM ${ident(t)}`).join(' UNION ALL '), db, ['-At', '-F', '\t']);
    return r.stdout.split('\n').filter(Boolean).map((l) => { const [name, n] = l.split('\t'); return { name, rows: Number(n) }; });
  },
  async mask(conn, db, rules, ctx) {
    for (const r of rules) { ctx.log('info', `Masking ${r.table}.${r.column} (${r.method})`); await psql(conn, ctx, maskSql('postgres', r), db); }
  },
  /**
   * Restore only some tables ("schema.table") from a custom-format dump, with their indexes, constraints, triggers
   * and owned sequences. rename_suffix restores them side by side as <table><suffix> instead of replacing them.
   */
  async restoreSelected(conn, db, file, ctx, opts) {
    if (!isPgDump(file)) throw new Error('Table-level restore needs a pg_dump custom-format backup');
    const tables = parseList(opts.tables).map((t) => (t.includes('.') ? t : 'public.' + t));
    const restoreBin = pgBin('pg_restore');
    const toc = (await run(restoreBin, ['-l', file], { log: ctx.log, signal: ctx.signal })).stdout.split('\n').map(parseTocLine).filter(Boolean);
    const depTypes = new Set(['INDEX', 'CONSTRAINT', 'FK CONSTRAINT', 'TRIGGER', 'DEFAULT', 'SEQUENCE OWNED BY', 'SEQUENCE', 'COMMENT', 'POLICY', 'ROW SECURITY', 'RULE']);
    const depList = ctx.tmp('deps.list');
    fs.writeFileSync(depList, toc.filter((e) => depTypes.has(e.type)).map((e) => e.line).join('\n') + '\n');
    const depSql = (await run(restoreBin, ['-L', depList, '-f', '-', file], { log: ctx.log, signal: ctx.signal })).stdout;
    const sel = selectTocEntries(toc, tables, splitTocSql(depSql));
    if (!sel.found.length) throw new Error(`None of the tables were found in the backup: ${tables.join(', ')}`);
    if (sel.missing.length) ctx.log('warn', `Not in the backup (skipped): ${sel.missing.join(', ')}`);
    const keepList = ctx.tmp('keep.list');
    fs.writeFileSync(keepList, toc.filter((e) => sel.ids.has(e.id)).map((e) => e.line).join('\n') + '\n');
    await this.ensureDatabase(conn, db, ctx, false);
    const suffix = opts.rename_suffix || '';
    ctx.log('info', `Restoring ${sel.found.length} table(s)${suffix ? ` as <name>${suffix}` : ''}: ${sel.found.join(', ')}`);
    if (!suffix) {
      await run(restoreBin, [...conArgs(conn), '-d', db, '--no-owner', '--no-privileges', '--exit-on-error', '--clean', '--if-exists', '-L', keepList, file],
        { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      return;
    }
    const plain = ctx.tmp('selected.sql'), renamed = ctx.tmp('renamed.sql');
    try {
      await run(restoreBin, ['--no-owner', '--no-privileges', '-L', keepList, '-f', plain, file], { log: ctx.log, signal: ctx.signal });
      await renamePgSqlFile(plain, renamed, sel.found, sel.sequences, suffix);
      await run(pgBin('psql'), [...conArgs(conn), '-d', db, '-v', 'ON_ERROR_STOP=1', '-q', '-f', renamed], { env: env(conn), log: ctx.log, signal: ctx.signal, mask: [conn.password] });
    } finally { rmrf(plain); rmrf(renamed); }
  },

  // ---- Native strategy: cluster-level physical chain (pg_basebackup --incremental, PG17+) ----
  native: {
    scope: 'cluster',
    async full(conn, _db, out, ctx) {
      const dir = tmpDir(ctx, 'pgbase');
      try {
        const manifest = await basebackup(conn, ctx, dir);
        await tarDirInto(dir, out, ctx);
        return { format: 'pg-physical', manifest, ext: '.tar' };
      } finally { rmrf(dir); }
    },
    async increment(conn, _db, { kind, parentMeta, baseMeta }, out, ctx) {
      const ref = kind === 'differential' ? baseMeta : parentMeta;
      if (!ref?.manifest) throw new Error('Reference backup has no backup_manifest');
      const dir = tmpDir(ctx, 'pginc'); const mf = ctx.tmp('ref_manifest');
      fs.writeFileSync(mf, zlib.gunzipSync(Buffer.from(ref.manifest, 'base64')));
      try {
        const manifest = await basebackup(conn, ctx, dir, mf);
        await tarDirInto(dir, out, ctx);
        return { format: 'pg-physical', manifest, ext: '.tar' };
      } finally { rmrf(dir); rmrf(mf); }
    },
    async restoreChain(_conn, _db, items, ctx, opts) {
      const target = opts.target_data_dir;
      if (!target) throw new Error('Physical PostgreSQL restore needs "target_data_dir": an empty directory on the worker/agent host. The server cannot be restored live.');
      if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`target_data_dir ${target} is not empty`);
      const dirs = [];
      for (const [i, it] of items.entries()) { const d = tmpDir(ctx, 'pgr' + i); await untar(it.file, d, ctx); dirs.push(d); }
      try {
        if (dirs.length === 1) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.cpSync(dirs[0], target, { recursive: true }); }
        else await run(pgBin('pg_combinebackup'), ['-o', target, ...dirs], { log: ctx.log, signal: ctx.signal });
        ctx.log('info', `Cluster data directory reconstructed in ${target}. Point a stopped PostgreSQL at it (chmod 700, owned by postgres) and start it.`);
      } finally { dirs.forEach(rmrf); }
    },
  },

  async snapshot(conn, _db, out, ctx) {
    ctx.log('info', 'Physical cluster snapshot with pg_basebackup');
    return this.native.full(conn, _db, out, ctx);
  },
  async restoreSnapshot(conn, db, file, ctx, opts) {
    return this.native.restoreChain(conn, db, [{ file }], ctx, opts);
  },
};
