import path from 'node:path';
import ssh2 from 'ssh2';
import { pipeline } from 'node:stream/promises';
import { rateOf, uploadStream } from './throttle.js';

const { Client } = ssh2;

export default function sftp(cfg) {
  let conn = null, sftpP = null;
  const root = (cfg.root || '/').replace(/\\/g, '/');
  const rp = (key) => path.posix.join(root, key);

  function session() {
    if (sftpP) return sftpP;
    sftpP = new Promise((resolve, reject) => {
      conn = new Client();
      conn.once('ready', () => conn.sftp((e, s) => (e ? reject(e) : resolve(s))))
        .once('error', (e) => { sftpP = null; reject(e); })
        .connect({
          host: cfg.host, port: cfg.port || 22, username: cfg.username, password: cfg.password || undefined,
          privateKey: cfg.private_key || undefined, passphrase: cfg.passphrase || undefined,
          readyTimeout: (cfg.timeout || 10) * 1000,
        });
    });
    return sftpP;
  }
  const call = (s, fn, ...a) => new Promise((r, j) => s[fn](...a, (e, v) => (e ? j(e) : r(v))));

  async function mkdirp(s, dir) {
    const parts = dir.split('/').filter(Boolean);
    let cur = dir.startsWith('/') ? '' : '.';
    for (const p of parts) {
      cur += '/' + p;
      try { await call(s, 'stat', cur); } catch { try { await call(s, 'mkdir', cur); } catch { /* race */ } }
    }
  }

  return {
    async put(file, key) {
      const s = await session();
      await mkdirp(s, path.posix.dirname(rp(key)));
      if (rateOf(cfg)) await pipeline(uploadStream(file, cfg), s.createWriteStream(rp(key) + '.part'));
      else await call(s, 'fastPut', file, rp(key) + '.part');
      try { await call(s, 'unlink', rp(key)); } catch { /* not there */ }
      await call(s, 'rename', rp(key) + '.part', rp(key));
    },
    async get(key, file) { const s = await session(); await call(s, 'fastGet', rp(key), file); },
    async getStream(key) { const s = await session(); return s.createReadStream(rp(key)); },
    async del(key) { const s = await session(); try { await call(s, 'unlink', rp(key)); } catch (e) { if (e.code !== 2) throw e; } },
    async exists(key) { const s = await session(); try { await call(s, 'stat', rp(key)); return true; } catch { return false; } },
    close() { try { conn?.end(); } catch { /* */ } sftpP = null; },
  };
}
