import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { rateOf, uploadStream } from './throttle.js';

export default function local(cfg) {
  const root = path.resolve(cfg.path || '.');
  const resolve = (key) => {
    const p = path.resolve(root, key);
    if (!p.startsWith(root)) throw new Error('Path escapes volume root');
    return p;
  };
  return {
    async put(file, key) {
      const dest = resolve(key);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (rateOf(cfg)) await pipeline(uploadStream(file, cfg), fs.createWriteStream(dest + '.part'));
      else await fs.promises.copyFile(file, dest + '.part');
      await fs.promises.rename(dest + '.part', dest);
    },
    async get(key, file) { fs.mkdirSync(path.dirname(file), { recursive: true }); await fs.promises.copyFile(resolve(key), file); },
    async getStream(key) { return fs.createReadStream(resolve(key)); },
    async del(key) { await fs.promises.rm(resolve(key), { force: true }); },
    async exists(key) { try { await fs.promises.access(resolve(key)); return true; } catch { return false; } },
    async usage() {
      let total = 0;
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else total += fs.statSync(p).size; } };
      if (fs.existsSync(root)) walk(root);
      return total;
    },
  };
}
