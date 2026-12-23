import fs from 'node:fs';
import path from 'node:path';
import { run, requireTool, formatCommand } from '../proc.js';
import { splitFlags, includedTables, pipeFileInto, rmrf } from './common.js';
import { ulid } from '../crypto.js';
import { maskSql } from '../backup/filters.js';

const server = (conn) => `${conn.host},${conn.port || 1433}`;
const qn = (s) => '[' + String(s).replace(/]/g, ']]') + ']';
const qs = (s) => "N'" + String(s).replace(/'/g, "''") + "'";

async function sqlcmd(conn, ctx, query, db) {
  const bin = requireTool('sqlcmd');
  const args = ['-S', server(conn), '-U', conn.username, '-b', '-h', '-1', '-W', '-s', '|', '-Q', 'SET NOCOUNT ON; ' + query];
  if (conn.options?.trust_server_certificate !== false) args.push('-C');
  if (db) args.push('-d', db);
  return run(bin, args, { env: { SQLCMDPASSWORD: conn.password || '' }, log: ctx.log, signal: ctx.signal, mask: [conn.password] });
}
const trust = (conn) => (conn.options?.trust_server_certificate !== false ? 'True' : 'False');

/** "schema.table" (as listTables returns it) → [schema].[table], the TableData format of sqlpackage. */
export function mssqlTableName(name) {
  const dot = name.indexOf('.');
  return dot > 0 ? `${qn(name.slice(0, dot))}.${qn(name.slice(dot + 1))}` : `[dbo].${qn(name)}`;
}

/** Extract data: every table, or only the plan's chosen tables (the schema of every object is always extracted). */
function tableDataArgs(opts, db) {
  const only = includedTables(opts, db);
  return only ? ['/p:ExtractAllTableData=false', ...only.map((t) => `/p:TableData=${mssqlTableName(t)}`)] : ['/p:ExtractAllTableData=true'];
}

function sqlpackageArgs(conn, action, db, file, opts = {}) {
  const src = action === 'Extract' || action === 'Export';
  const p = src ? 'Source' : 'Target';
  return [`/Action:${action}`, `/${p}ServerName:${server(conn)}`, `/${p}DatabaseName:${db}`, `/${p}User:${conn.username}`, `/${p}Password:${conn.password || ''}`,
    `/${p}TrustServerCertificate:${trust(conn)}`, `/${src ? 'TargetFile' : 'SourceFile'}:${file}`,
    ...(action === 'Extract' ? [...tableDataArgs(opts, db), '/p:VerifyExtraction=false', '/p:IgnoreUserLoginMappings=true'] : []),
    ...splitFlags(opts.extra_flags)];
}

function share(conn) {
  const s = conn.options?.native_share_server_path, l = conn.options?.native_share_local_path;
  if (!s || !l) throw new Error('SQL Server native backups need "native_share_server_path" and "native_share_local_path" in the server settings (a folder both SQL Server and Vaultbase can reach).');
  const sep = s.includes('\\') ? '\\' : '/';
  return { server: (n) => s.replace(/[\\/]$/, '') + sep + n, local: (n) => path.join(l, n) };
}

async function nativeBackup(conn, db, kind, out, ctx) {
  const sh = share(conn); const name = `vaultbase_${ulid()}.${kind === 'log' ? 'trn' : 'bak'}`;
  const opts = ['INIT', 'CHECKSUM', ...(kind === 'differential' ? ['DIFFERENTIAL'] : []), ...(kind === 'copy_only' ? ['COPY_ONLY'] : [])];
  if (kind === 'log') {
    const rm = await sqlcmd(conn, ctx, `SELECT recovery_model_desc FROM sys.databases WHERE name = ${qs(db)}`);
    if (/SIMPLE/i.test(rm.stdout)) throw new Error(`Database ${db} uses the SIMPLE recovery model: log (incremental) backups need FULL or BULK_LOGGED. Use differential or the delta strategy.`);
  }
  const stmt = `${kind === 'log' ? 'BACKUP LOG' : 'BACKUP DATABASE'} ${qn(db)} TO DISK = ${qs(sh.server(name))} WITH ${opts.join(', ')}`;
  const startedAt = Date.now();
  await sqlcmd(conn, ctx, stmt + ', COMPRESSION').catch(() => { ctx.log('info', 'Backup compression unsupported by this edition, retrying without'); return sqlcmd(conn, ctx, stmt); });
  const local = sh.local(name);
  try { await pipeFileInto(local, out); } finally { rmrf(local); }
  // A log backup holds everything committed before it started; a full/differential restores to its end.
  const at = kind === 'log' ? startedAt : Date.now();
  return { format: 'mssql-native', kind, ext: kind === 'log' ? '.trn' : '.bak', pitr_to: at, ...(kind === 'log' ? {} : { pitr_from: at }) };
}

async function nativeRestore(conn, db, items, ctx, opts) {
  const sh = share(conn); const staged = [];
  try {
    for (const it of items) { const n = `vaultbase_restore_${ulid()}.bak`; fs.copyFileSync(it.file, sh.local(n)); staged.push({ ...it, name: n }); }
    let move = '';
    if (opts.source_database && opts.source_database !== db) {
      const fl = await sqlcmd(conn, ctx, `RESTORE FILELISTONLY FROM DISK = ${qs(sh.server(staged[0].name))}`);
      const paths = await sqlcmd(conn, ctx, "SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(400)) + '|' + CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(400))");
      const [dataDir, logDir] = paths.stdout.trim().split('|');
      const files = fl.stdout.split('\n').map((l) => l.split('|')).filter((c) => c.length > 3 && c[0].trim());
      move = files.map((c, i) => `, MOVE ${qs(c[0].trim())} TO ${qs((c[2].trim() === 'L' ? logDir : dataDir) + db + (c[2].trim() === 'L' ? `_log${i}.ldf` : `_${i}.mdf`))}`).join('');
    }
    let stopAt = '';
    if (opts.stop_at) {
      const last = staged[staged.length - 1];
      if (last.meta?.kind !== 'log') ctx.log('warn', 'Point-in-time stop ignored: the chain does not end with a log backup');
      else {
        // STOPAT is read in the server's local time.
        const off = Number((await sqlcmd(conn, ctx, 'SELECT DATEDIFF(minute, SYSUTCDATETIME(), SYSDATETIME())')).stdout.trim()) || 0;
        stopAt = new Date(Number(opts.stop_at) + off * 60000).toISOString().replace('Z', '').slice(0, 23);
        ctx.log('info', `Point-in-time stop at ${new Date(Number(opts.stop_at)).toISOString()} (server time ${stopAt})`);
      }
    }
    await sqlcmd(conn, ctx, `IF DB_ID(${qs(db)}) IS NOT NULL ALTER DATABASE ${qn(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE`).catch(() => {});
    for (const [i, it] of staged.entries()) {
      const isLog = it.meta?.kind === 'log';
      const stop = stopAt && i === staged.length - 1 ? `, STOPAT = ${qs(stopAt)}` : '';
      const stmt = `${isLog ? 'RESTORE LOG' : 'RESTORE DATABASE'} ${qn(db)} FROM DISK = ${qs(sh.server(it.name))} WITH NORECOVERY${i === 0 ? ', REPLACE' + move : ''}${stop}`;
      ctx.log('info', `Applying ${it.backup_type} (${isLog ? 'log' : it.meta?.kind || 'full'})`);
      await sqlcmd(conn, ctx, stmt);
    }
    await sqlcmd(conn, ctx, `RESTORE DATABASE ${qn(db)} WITH RECOVERY`);
    await sqlcmd(conn, ctx, `ALTER DATABASE ${qn(db)} SET MULTI_USER`).catch(() => {});
  } finally { staged.forEach((s) => rmrf(sh.local(s.name))); }
}

export default {
  async test(conn, ctx) {
    const r = await sqlcmd(conn, ctx, 'SELECT @@VERSION');
    return { version: r.stdout.trim().split('\n')[0] };
  },
  async listDatabases(conn, ctx) {
    const r = await sqlcmd(conn, ctx, "SELECT name FROM sys.databases WHERE database_id > 4 AND state_desc = 'ONLINE' ORDER BY name");
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  async listTables(conn, db, ctx) {
    const r = await sqlcmd(conn, ctx, "SELECT s.name + '.' + t.name FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id ORDER BY 1", db);
    return r.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  },
  async query(conn, db, statement, ctx) {
    const r = await sqlcmd(conn, ctx, statement, db);
    return { columns: [], rows: r.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean).map((l) => l.split('|')) };
  },
  async exec(conn, db, statement, ctx) { await sqlcmd(conn, ctx, statement, db); },
  async rowCounts(conn, db, ctx) {
    const r = await sqlcmd(conn, ctx, "SELECT s.name + '.' + t.name, SUM(p.rows) FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) GROUP BY s.name, t.name ORDER BY 1", db);
    return r.stdout.split('\n').filter((l) => l.includes('|')).map((l) => { const [name, n] = l.split('|'); return { name: name.trim(), rows: Number(n) }; });
  },
  async dropDatabase(conn, db, ctx) {
    await sqlcmd(conn, ctx, `IF DB_ID(${qs(db)}) IS NOT NULL BEGIN ALTER DATABASE ${qn(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${qn(db)}; END`);
  },
  async mask(conn, db, rules, ctx) {
    for (const r of rules) { ctx.log('info', `Masking ${r.table}.${r.column} (${r.method})`); await sqlcmd(conn, ctx, maskSql('mssql', r), db); }
  },
  ext: () => '.dacpac',
  async preview(conn, db, opts) { return formatCommand('sqlpackage', sqlpackageArgs(conn, 'Extract', db, '<tmp>.dacpac', opts), [conn.password]); },
  async dump(conn, db, out, ctx, opts) {
    const file = ctx.tmp('extract.dacpac');
    try {
      await run(requireTool('sqlpackage'), sqlpackageArgs(conn, 'Extract', db, file, opts), { log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      await pipeFileInto(file, out);
    } finally { rmrf(file); }
    return { format: 'dacpac' };
  },
  async restore(conn, db, file, ctx, opts, meta = {}) {
    // A partial backup carries every table's structure but only some tables' data. Publishing it overwrites those
    // tables' data and leaves the other tables' rows alone, but it still aligns every table's structure with the
    // backup: refuse anything that would lose data (e.g. a column added since) instead of dropping it.
    const partial = !!meta.tables?.length;
    if (partial && opts.drop !== false) throw new Error('A partial SQL Server backup must not drop the target database');
    if (opts.drop !== false) {
      ctx.log('info', `Dropping database ${db} if it exists`);
      await sqlcmd(conn, ctx, `IF DB_ID(${qs(db)}) IS NOT NULL BEGIN ALTER DATABASE ${qn(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${qn(db)}; END`);
    }
    const ext = file.endsWith('.bacpac') ? 'bacpac' : 'dacpac';
    const staged = ctx.tmp('restore.' + ext); fs.copyFileSync(file, staged);
    try {
      const args = ext === 'bacpac'
        ? sqlpackageArgs(conn, 'Import', db, staged)
        : [...sqlpackageArgs(conn, 'Publish', db, staged), '/p:CreateNewDatabase=' + (opts.drop !== false ? 'true' : 'false'),
          ...(partial ? ['/p:BlockOnPossibleDataLoss=true', '/p:DropObjectsNotInSource=false', '/p:IncludeTransactionalScripts=true'] : ['/p:BlockOnPossibleDataLoss=false'])];
      if (partial) ctx.log('info', `Publishing ${meta.tables.length} table(s) of data; the structure of other tables is only changed where no data is lost`);
      try { await run(requireTool('sqlpackage'), args, { log: ctx.log, signal: ctx.signal, mask: [conn.password] }); } catch (e) {
        if (partial && /data loss/i.test(`${e.message} ${e.stderr || ''}`)) throw new Error(`The target database has changed since this backup (restoring it would lose data outside the backed-up tables), so the restore was stopped to keep that data. Restore into a new database instead. ${e.message}`);
        throw e;
      }
    } finally { rmrf(staged); }
  },
  native: {
    requiresShare: true,
    pitr: true,
    full: (conn, db, out, ctx) => nativeBackup(conn, db, 'full', out, ctx),
    increment: (conn, db, { kind }, out, ctx) => nativeBackup(conn, db, kind === 'differential' ? 'differential' : 'log', out, ctx),
    restoreChain: (conn, db, items, ctx, opts) => nativeRestore(conn, db, items, ctx, opts),
  },
  async snapshot(conn, db, out, ctx) {
    if (conn.options?.native_share_server_path && conn.options?.native_share_local_path) {
      ctx.log('info', 'COPY_ONLY native snapshot (does not disturb the differential/log chain)');
      return nativeBackup(conn, db, 'copy_only', out, ctx);
    }
    ctx.log('info', 'Transactionally consistent .bacpac export (sqlpackage Export)');
    const file = ctx.tmp('export.bacpac');
    try {
      await run(requireTool('sqlpackage'), sqlpackageArgs(conn, 'Export', db, file), { log: ctx.log, signal: ctx.signal, mask: [conn.password] });
      await pipeFileInto(file, out);
    } finally { rmrf(file); }
    return { format: 'bacpac', ext: '.bacpac' };
  },
  async restoreSnapshot(conn, db, file, ctx, opts, meta) {
    if (meta.format === 'mssql-native') return nativeRestore(conn, db, [{ file, meta, backup_type: 'snapshot' }], ctx, opts);
    const f2 = file + '.bacpac'; fs.renameSync(file, f2);
    if (opts.drop !== false) await sqlcmd(conn, ctx, `IF DB_ID(${qs(db)}) IS NOT NULL BEGIN ALTER DATABASE ${qn(db)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${qn(db)}; END`);
    return this.restore(conn, db, f2, ctx, { ...opts, drop: false });
  },
};
