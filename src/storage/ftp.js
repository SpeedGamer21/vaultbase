import path from 'node:path';
import { PassThrough } from 'node:stream';
import * as basicFtp from 'basic-ftp';
import { uploadStream } from './throttle.js';

export default function ftp(cfg) {
  let client = null;
  const root = (cfg.root || '/').replace(/\\/g, '/');
  const rp = (key) => path.posix.join(root, key);
  async function c() {
    if (client && !client.closed) return client;
    client = new basicFtp.Client((cfg.timeout || 90) * 1000);
    await client.access({
      host: cfg.host, port: cfg.port || 21, user: cfg.username || 'anonymous', password: cfg.password || '',
      secure: !!cfg.ssl, secureOptions: { rejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' },
    });
    // basic-ftp always uses passive mode (active mode is rarely reachable through NAT/containers).
    return client;
  }
  return {
    async put(file, key) {
      const cl = await c();
      await cl.ensureDir(path.posix.dirname(rp(key)));
      await cl.cd('/');
      await cl.uploadFrom(uploadStream(file, cfg), rp(key));
    },
    async get(key, file) { const cl = await c(); await cl.downloadTo(file, rp(key)); },
    async getStream(key) {
      const cl = await c(); const pt = new PassThrough();
      cl.downloadTo(pt, rp(key)).catch((e) => pt.destroy(e));
      return pt;
    },
    async del(key) { const cl = await c(); try { await cl.remove(rp(key)); } catch (e) { if (e.code !== 550) throw e; } },
    async exists(key) { const cl = await c(); try { await cl.size(rp(key)); return true; } catch { return false; } },
    close() { client?.close(); },
  };
}
