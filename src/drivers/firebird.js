import { run, requireTool, formatCommand } from '../proc.js';
import { splitFlags } from './common.js';

const spec = (conn, db) => `${conn.host}/${conn.port || 3050}:${db}`;
const env = (conn) => ({ ISC_USER: conn.username || 'SYSDBA', ISC_PASSWORD: conn.password || '' });
const gbak = () => requireTool('gbak');
const isql = () => requireTool('isql-fb', 'isql');

async function isqlRun(conn, db, sql, ctx) {
  return run(isql(), ['-q', spec(conn, db)], { env: env(conn), input: sql + '\n', log: ctx.log, signal: ctx.signal });
}

export default {
  async test(conn, ctx) {
    const db = conn.options?.paths?.[0];
    if (!db) throw new Error('No database path configured');
    const r = await isqlRun(conn, db, "SELECT rdb$get_context('SYSTEM','ENGINE_VERSION') FROM rdb$database;", ctx);
    return { version: 'Firebird ' + ((r.stdout.match(/\d+\.\d+\.\d+/) || ['?'])[0]) };
  },
  async listDatabases(conn) { return conn.options?.paths || []; },
  async listTables(conn, db, ctx) {
    const r = await isqlRun(conn, db, 'SET HEADING OFF; SELECT TRIM(rdb$relation_name) FROM rdb$relations WHERE COALESCE(rdb$system_flag,0) = 0;', ctx);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  ext: () => '.fbk',
  async preview(conn, db, opts) { return formatCommand('gbak', ['-b', '-g', spec(conn, db), 'stdout', ...splitFlags(opts.extra_flags)]); },
  async dump(conn, db, out, ctx, opts) {
    await run(gbak(), ['-b', '-g', ...splitFlags(opts.extra_flags), spec(conn, db), 'stdout'], { env: env(conn), stdout: out, log: ctx.log, signal: ctx.signal });
    return { format: 'fbk' };
  },
  async restore(conn, db, file, ctx) {
    ctx.log('info', `Restoring (gbak -rep) into ${db}`);
    await run(gbak(), ['-rep', 'stdin', spec(conn, db)], { env: env(conn), inputFile: file, log: ctx.log, signal: ctx.signal });
  },
  async snapshot(conn, db, out, ctx, opts) {
    ctx.log('info', 'gbak backup inside a single snapshot transaction (consistent point in time)');
    return { ...(await this.dump(conn, db, out, ctx, opts)), ext: '.fbk' };
  },
  async restoreSnapshot(conn, db, file, ctx, opts) { return this.restore(conn, db, file, ctx, opts); },
  async dropDatabase(conn, db, ctx) {
    await isqlRun(conn, db, 'DROP DATABASE;', ctx).catch((e) => ctx.log('warn', `Could not drop ${db}: ${e.message}`));
  },
};
