// Where the web UI files live. From a checkout: ./public. Inside the single-file executable (vaultbase / vaultbase.exe)
// they are embedded as SEA assets and unpacked once per build into DATA_DIR/ui/<hash>.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sea from 'node:sea';
import { config } from './config.js';

export const isSea = () => { try { return sea.isSea(); } catch { return false; } };

export function publicDir() {
  if (process.env.VB_PUBLIC_DIR) return path.resolve(process.env.VB_PUBLIC_DIR);
  if (!isSea()) {
    const here = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : path.join(process.cwd(), 'src');
    return path.join(here, '..', 'public');
  }
  const manifest = JSON.parse(sea.getAsset('public-manifest.json', 'utf8'));
  const dir = path.join(config.dataDir, 'ui', manifest.hash);
  if (!fs.existsSync(path.join(dir, '.complete'))) {
    for (const f of manifest.files) {
      const out = path.join(dir, ...f.split('/'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(sea.getAsset('public/' + f)));
    }
    fs.writeFileSync(path.join(dir, '.complete'), manifest.hash);
    // drop UIs unpacked by older builds
    for (const old of fs.readdirSync(path.dirname(dir))) if (old !== manifest.hash) fs.rmSync(path.join(path.dirname(dir), old), { recursive: true, force: true });
  }
  return dir;
}
