import fs from 'node:fs';
import path from 'node:path';
import * as sqlite from 'node:sqlite';
import { pipeFileInto, rmrf } from './common.js';
import { sftpOf } from '../ssh.js';

const SIDE = ['-wal', '-shm', '-journal'];
const call = (s, fn, ...a) => new Promise((r, j) => s[fn](...a, (e, v) => (e ? j(e) : r(v))));

function sshExec(client, cmd) {
  return new Promise((resolve, reject) => client.exec(cmd, (err, st) => {
    if (err) return reject(err);
    let out = '', errOut = ''; st.on('data', (d) => (out += d)).stderr.on('data', (d) => (errOut += d));
    st.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(errOut || `exit ${code}`))));
  }));
}
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

async function onlineCopy(src, dest) {
  fs.rmSync(dest, { force: true });
  if (typeof sqlite.backup === 'function') {
    const db = new sqlite.DatabaseSync(src, { readOnly: true });
    try { await sqlite.backup(db, dest); } finally { db.close(); }
  } else {
    const db = new sqlite.DatabaseSync(src, { readOnly: true });
    try { db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`); } finally { db.close(); }
  }
}

async function remoteCopy(conn, src, local, ctx, vacuum = false) {
  const client = conn.sshClient;
  const tmpRemote = `/tmp/vaultbase-${Date.now()}.db`;
  let source = src;
  try {
    const cmd = vacuum ? `sqlite3 ${shq(src)} ${shq(`VACUUM INTO '${tmpRemote}'`)}` : `sqlite3 ${shq(src)} ${shq(`.backup '${tmpRemote}'`)}`;
    await sshExec(client, cmd);
    source = tmpRemote;
    ctx.log('info', 'Consistent remote copy taken with sqlite3 on the host');
  } catch {
    ctx.log('warn', 'sqlite3 not available on the remote host: copying the file over SFTP (stop writers for a consistent copy)');
  }
  const sftp = await sftpOf(client);
  await call(sftp, 'fastGet', source, local);
  if (source === tmpRemote) await call(sftp, 'unlink', tmpRemote).catch(() => {});
}

export default {
  async test(conn) {
    const paths = conn.options?.paths || [];
    if (!paths.length) throw new Error('No database paths configured');
    if (conn.sshClient) {
      const sftp = await sftpOf(conn.sshClient);
      for (const p of paths) await call(sftp, 'stat', p).catch(() => { throw new Error(`Not found on remote host: ${p}`); });
      return { version: `SQLite (remote, ${paths.length} file(s))` };
    }
    for (const p of paths) if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
    const d = new sqlite.DatabaseSync(paths[0], { readOnly: true });
    try { return { version: 'SQLite ' + d.prepare('SELECT sqlite_version() AS v').get().v }; } finally { d.close(); }
  },
  async listDatabases(conn) { return conn.options?.paths || []; },
  async listTables(conn, db) {
    const d = new sqlite.DatabaseSync(db, { readOnly: true });
    try { return d.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name); } finally { d.close(); }
  },
  ext: () => '.sqlite',
  async preview(_conn, db) { return `online backup API: ${db} → <tmp>.sqlite`; },
  async dump(conn, db, out, ctx) {
    const tmp = ctx.tmp('copy.sqlite');
    try {
      if (conn.sshClient) await remoteCopy(conn, db, tmp, ctx);
      else await onlineCopy(db, tmp);
      await pipeFileInto(tmp, out);
    } finally { rmrf(tmp); }
    return { format: 'sqlite' };
  },
  async restore(conn, db, file, ctx) {
    ctx.log('info', `Restoring file to ${db}`);
    if (conn.sshClient) {
      const sftp = await sftpOf(conn.sshClient);
      await call(sftp, 'fastPut', file, db + '.vaultbase-restore');
      for (const s of SIDE) await call(sftp, 'unlink', db + s).catch(() => {});
      await call(sftp, 'unlink', db).catch(() => {});
      await call(sftp, 'rename', db + '.vaultbase-restore', db);
      return;
    }
    fs.mkdirSync(path.dirname(path.resolve(db)), { recursive: true });
    fs.copyFileSync(file, db + '.vaultbase-restore');
    for (const s of SIDE) fs.rmSync(db + s, { force: true });
    fs.renameSync(db + '.vaultbase-restore', db);
  },
  async query(conn, db, sqlText) {
    if (conn.sshClient) throw new Error('Data browser is not available for SQLite over SSH');
    const d = new sqlite.DatabaseSync(db, { readOnly: true });
    try {
      const st = d.prepare(sqlText);
      const rows = st.all().slice(0, 1000);
      const columns = rows.length ? Object.keys(rows[0]) : (st.columns?.().map((c) => c.name) || []);
      return { columns, rows: rows.map((r) => columns.map((c) => (r[c] instanceof Uint8Array ? `<blob ${r[c].length} bytes>` : r[c]))) };
    } finally { d.close(); }
  },
  async snapshot(conn, db, out, ctx) {
    const tmp = ctx.tmp('vacuum.sqlite');
    try {
      if (conn.sshClient) await remoteCopy(conn, db, tmp, ctx, true);
      else {
        const d = new sqlite.DatabaseSync(db, { readOnly: true });
        try { d.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); } finally { d.close(); }
      }
      ctx.log('info', 'Compacted point-in-time image created with VACUUM INTO');
      await pipeFileInto(tmp, out);
    } finally { rmrf(tmp); }
    return { format: 'sqlite', ext: '.sqlite' };
  },
  async restoreSnapshot(conn, db, file, ctx, opts) { return this.restore(conn, db, file, ctx, opts); },
};
