import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { ulid } from '../crypto.js';
import { run, requireTool } from '../proc.js';
import { streamToFile } from './index.js';

// SMB2/3 via smbclient (samba-client). Credentials go through a 0600 auth file, never argv.
export default function smb(cfg) {
  const root = (cfg.root || '').replace(/\\/g, '/').replace(/^\/|\/$/g, '');
  const rp = (key) => [root, key].filter(Boolean).join('/');
  const quote = (s) => '"' + s.replace(/"/g, '') + '"';
  async function exec(cmds) {
    const bin = requireTool('smbclient');
    const auth = path.join(config.tmpDir, `smb-${ulid()}.auth`);
    fs.writeFileSync(auth, `username=${cfg.username || 'guest'}\npassword=${cfg.password || ''}\ndomain=${cfg.domain || 'WORKGROUP'}\n`, { mode: 0o600 });
    try {
      return await run(bin, [`//${cfg.host}/${cfg.share}`, '-A', auth, '-m', 'SMB3', '-c', cmds.join('; ')]);
    } finally { fs.rmSync(auth, { force: true }); }
  }
  async function mkdirs(dir) {
    const parts = dir.split('/').filter(Boolean); const cmds = []; let cur = '';
    for (const p of parts) { cur = cur ? cur + '/' + p : p; cmds.push(`mkdir ${quote(cur)}`); }
    if (cmds.length) await exec(cmds).catch(() => { /* existing dirs return errors */ });
  }
  return {
    async put(file, key) { await mkdirs(path.posix.dirname(rp(key))); await exec([`put ${quote(file)} ${quote(rp(key))}`]); },
    async get(key, file) { await exec([`get ${quote(rp(key))} ${quote(file)}`]); },
    async getStream(key) {
      const tmp = path.join(config.tmpDir, `smb-dl-${ulid()}`);
      await this.get(key, tmp);
      const s = fs.createReadStream(tmp); s.on('close', () => fs.rmSync(tmp, { force: true }));
      return s;
    },
    async del(key) { await exec([`del ${quote(rp(key))}`]).catch((e) => { if (!/NO_SUCH_FILE|NOT_FOUND/.test(e.message)) throw e; }); },
    async exists(key) {
      try { const r = await exec([`allinfo ${quote(rp(key))}`]); return !/NT_STATUS_OBJECT_NAME_NOT_FOUND/.test(r.stdout); } catch { return false; }
    },
  };
}
export { streamToFile };
