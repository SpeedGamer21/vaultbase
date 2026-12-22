import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { run, which, requireTool, formatCommand } from '../proc.js';
import { parseList } from './common.js';
import { globToRegex } from '../backup/filters.js';

// Read-only commands allowed in restore-drill checks.
const CHECK_COMMANDS = new Set(['DBSIZE', 'EXISTS', 'GET', 'STRLEN', 'TYPE', 'TTL', 'PTTL', 'HLEN', 'HGET', 'LLEN', 'SCARD', 'ZCARD', 'XLEN', 'SISMEMBER', 'HEXISTS']);

// ---------- minimal RESP client ----------
function encode(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) { const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a)); parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')); }
  return Buffer.concat(parts);
}

class RespParser {
  constructor() { this.buf = Buffer.alloc(0); }
  push(d) { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; }
  next() { const r = this._parse(0); if (!r) return undefined; this.buf = this.buf.subarray(r.end); return r.value; }
  _parse(i) {
    if (i >= this.buf.length) return null;
    const nl = this.buf.indexOf('\r\n', i); if (nl < 0) return null;
    const t = String.fromCharCode(this.buf[i]); const line = this.buf.toString('utf8', i + 1, nl);
    if (t === '+') return { value: line, end: nl + 2 };
    if (t === '-') return { value: new Error(line), end: nl + 2 };
    if (t === ':') return { value: Number(line), end: nl + 2 };
    if (t === '$') { const n = Number(line); if (n < 0) return { value: null, end: nl + 2 }; if (this.buf.length < nl + 2 + n + 2) return null; return { value: this.buf.subarray(nl + 2, nl + 2 + n), end: nl + 2 + n + 2 }; }
    if (t === '*') {
      const n = Number(line); if (n < 0) return { value: null, end: nl + 2 };
      const arr = []; let p = nl + 2;
      for (let k = 0; k < n; k++) { const r = this._parse(p); if (!r) return null; arr.push(r.value); p = r.end; }
      return { value: arr, end: p };
    }
    throw new Error('Bad RESP type ' + t);
  }
}

async function connect(conn) {
  const sock = await new Promise((resolve, reject) => {
    const o = { host: conn.host, port: conn.port || 6379 };
    const s = conn.options?.tls ? tls.connect({ ...o, servername: conn.host }) : net.connect(o);
    s.once(conn.options?.tls ? 'secureConnect' : 'connect', () => resolve(s)).once('error', reject);
    s.setTimeout(30000, () => s.destroy(new Error('Redis connection timeout')));
  });
  const parser = new RespParser(); const waiters = [];
  sock.on('data', (d) => { parser.push(d); let v; while ((v = parser.next()) !== undefined) { const w = waiters.shift(); w?.(v); } });
  const cmd = (...args) => new Promise((resolve, reject) => {
    waiters.push((v) => (v instanceof Error ? reject(v) : resolve(v)));
    sock.write(encode(args));
  });
  const c = { sock, cmd, waiters, close: () => sock.end() };
  if (conn.password) await cmd('AUTH', ...(conn.username ? [conn.username] : []), conn.password);
  return c;
}

const cli = (conn) => (conn.type === 'valkey' ? which('valkey-cli') || requireTool('redis-cli') : requireTool('redis-cli', 'valkey-cli'));
function cliArgs(conn) {
  const a = ['-h', conn.host, '-p', String(conn.port || 6379), '--no-auth-warning'];
  if (conn.username) a.push('--user', conn.username);
  if (conn.options?.tls) a.push('--tls');
  return a;
}
const authEnv = (conn) => (conn.password ? { REDISCLI_AUTH: conn.password } : {});
const dbIndex = (conn, db) => (/^db\d+$/.test(db) ? Number(db.slice(2)) : Number(conn.options?.db_index || 0));

async function rdb(conn, out, ctx) {
  await run(cli(conn), [...cliArgs(conn), '--rdb', '-'], { env: authEnv(conn), stdout: out, log: ctx.log, signal: ctx.signal });
  return { format: 'rdb' };
}

export default {
  async test(conn) {
    const c = await connect(conn);
    try {
      await c.cmd('PING');
      const info = (await c.cmd('INFO', 'server')).toString();
      const v = (info.match(/valkey_version:(\S+)/) || [])[1];
      return { version: v ? 'Valkey ' + v : 'Redis ' + ((info.match(/redis_version:(\S+)/) || [])[1] || '?') };
    } finally { c.close(); }
  },
  async listDatabases(conn) {
    if ((conn.options?.format || 'rdb') === 'rdb') return ['instance'];
    const c = await connect(conn);
    try {
      const ks = (await c.cmd('INFO', 'keyspace')).toString();
      const dbs = [...ks.matchAll(/^(db\d+):/gm)].map((m) => m[1]);
      return dbs.length ? dbs : ['db' + (conn.options?.db_index || 0)];
    } finally { c.close(); }
  },
  ext: (conn) => ((conn.options?.format || 'rdb') === 'rdb' ? '.rdb' : '.resp'),
  async preview(conn) {
    return (conn.options?.format || 'rdb') === 'rdb' ? formatCommand('redis-cli', [...cliArgs(conn), '--rdb', '-']) : 'SCAN + DUMP/PTTL stream → RESTORE … REPLACE commands';
  },
  async dump(conn, db, out, ctx) {
    if ((conn.options?.format || 'rdb') === 'rdb') return rdb(conn, out, ctx);
    const c = await connect(conn);
    let keys = 0;
    try {
      await c.cmd('SELECT', dbIndex(conn, db));
      let cursor = '0';
      do {
        if (ctx.signal?.aborted) throw new Error('Cancelled');
        const [next, batch] = await c.cmd('SCAN', cursor, 'COUNT', 1000);
        cursor = next.toString();
        const res = await Promise.all(batch.map((k) => Promise.all([c.cmd('DUMP', k), c.cmd('PTTL', k)])));
        for (let i = 0; i < batch.length; i++) {
          const [payload, ttl] = res[i];
          if (payload === null || ttl === -2) continue;
          if (!out.write(encode(['RESTORE', batch[i], ttl > 0 ? ttl : 0, payload, 'REPLACE']))) await new Promise((r) => out.once('drain', r));
          keys++;
        }
      } while (cursor !== '0');
    } finally { c.close(); }
    ctx.log('info', `Dumped ${keys} keys`);
    return { format: 'resp', keys };
  },
  async restore(conn, db, file, ctx, opts, meta = {}) {
    const head = Buffer.alloc(5); const fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 5, 0); fs.closeSync(fd);
    if (head.toString() === 'REDIS') throw new Error('RDB files cannot be restored remotely: copy the file to the server data dir (dump.rdb) and restart Redis/Valkey. Use the "logical" format for restorable backups.');
    const c = await connect(conn);
    try {
      await c.cmd('SELECT', dbIndex(conn, db));
      if (opts.drop !== false) { ctx.log('info', 'FLUSHDB on target'); await c.cmd('FLUSHDB'); }
      // Stream raw RESP commands and count replies.
      const parser = new RespParser(); let replies = 0, errors = 0, sent = 0, finished = false, resolveDone = null;
      const check = () => { if (finished && replies >= sent) resolveDone?.(); };
      c.sock.removeAllListeners('data');
      c.sock.setTimeout(0);
      c.sock.on('data', (d) => {
        parser.push(d); let v;
        while ((v = parser.next()) !== undefined) { replies++; if (v instanceof Error) { errors++; if (errors <= 5) ctx.log('warn', v.message); } }
        check();
      });
      const counter = new RespParser();
      for await (const chunk of fs.createReadStream(file)) {
        counter.push(chunk); while (counter.next() !== undefined) sent++;
        if (!c.sock.write(chunk)) await new Promise((r) => c.sock.once('drain', r));
      }
      finished = true;
      await new Promise((r) => { resolveDone = r; check(); });
      ctx.log('info', `Restored ${sent - errors}/${sent} keys${errors ? `, ${errors} errors` : ''}`);
      if (errors && errors === sent) throw new Error('All RESTORE commands failed');
    } finally { c.close(); }
  },
  async query(conn, db, statement, ctx) {
    const args = String(statement).trim().split(/\s+/).filter(Boolean);
    const cmdName = (args[0] || '').toUpperCase();
    if (!CHECK_COMMANDS.has(cmdName)) throw new Error(`Only read-only commands are allowed in checks: ${[...CHECK_COMMANDS].join(', ')}`);
    const c = await connect(conn);
    try {
      await c.cmd('SELECT', dbIndex(conn, db));
      const v = await c.cmd(cmdName, ...args.slice(1));
      return { columns: ['result'], rows: [[Buffer.isBuffer(v) ? v.toString() : v]] };
    } finally { c.close(); }
  },
  async rowCounts(conn, db) {
    const c = await connect(conn);
    try { await c.cmd('SELECT', dbIndex(conn, db)); return [{ name: 'keys', rows: Number(await c.cmd('DBSIZE')) }]; } finally { c.close(); }
  },
  async dropDatabase(conn, db, ctx) {
    const c = await connect(conn);
    try { await c.cmd('SELECT', dbIndex(conn, db)); ctx.log('info', `FLUSHDB on db${dbIndex(conn, db)}`); await c.cmd('FLUSHDB'); } finally { c.close(); }
  },
  /** Restore only keys matching the glob patterns in opts.tables (e.g. "session:*"). Never flushes. */
  async restoreSelected(conn, db, file, ctx, opts) {
    const res = parseList(opts.tables).map(globToRegex);
    const out = ctx.tmp('selected.resp');
    const w = fs.createWriteStream(out);
    const p = new RespParser(); let kept = 0, total = 0;
    for await (const chunk of fs.createReadStream(file)) {
      p.push(chunk); let v;
      while ((v = p.next()) !== undefined) {
        total++;
        if (Array.isArray(v) && v[1] && res.some((re) => re.test(v[1].toString()))) { kept++; if (!w.write(encode(v))) await once(w, 'drain'); }
      }
    }
    w.end(); await once(w, 'finish');
    ctx.log('info', `${kept} of ${total} keys match ${parseList(opts.tables).join(', ')}`);
    if (!kept) throw new Error('No key in the backup matches the patterns');
    try { await this.restore(conn, db, out, ctx, { ...opts, drop: false }); } finally { fs.rmSync(out, { force: true }); }
  },
  async snapshot(conn, _db, out, ctx) { ctx.log('info', 'RDB point-in-time snapshot'); return { ...(await rdb(conn, out, ctx)), ext: '.rdb' }; },
  async restoreSnapshot(conn, db, file, ctx, opts) { return this.restore(conn, db, file, ctx, opts); },
};
