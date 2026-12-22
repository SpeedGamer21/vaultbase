import fs from 'node:fs';
import { Readable } from 'node:stream';
import { streamToFile } from './index.js';
import { pace } from './throttle.js';

// Google Drive (My Drive) via REST. Keys are flattened into file names inside the folder.
export default function gdrive(cfg) {
  let token = null, tokenExp = 0;
  const name = (key) => key.replace(/\//g, '__');
  async function auth() {
    if (token && Date.now() < tokenExp - 60000) return token;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg.client_id, client_secret: cfg.client_secret, refresh_token: cfg.refresh_token, grant_type: 'refresh_token' }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error('Google token refresh failed: ' + (j.error_description || j.error));
    token = j.access_token; tokenExp = Date.now() + j.expires_in * 1000;
    return token;
  }
  async function api(url, init = {}) {
    const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), authorization: 'Bearer ' + (await auth()) } });
    if (!r.ok) throw new Error(`Google Drive API ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r;
  }
  async function findId(key) {
    const parent = cfg.folder_id ? ` and '${cfg.folder_id}' in parents` : '';
    const qs = new URLSearchParams({ q: `name = '${name(key).replace(/'/g, "\\'")}' and trashed = false${parent}`, fields: 'files(id)', spaces: 'drive' });
    const j = await (await api('https://www.googleapis.com/drive/v3/files?' + qs)).json();
    return j.files?.[0]?.id || null;
  }
  return {
    async put(file, key) {
      const size = fs.statSync(file).size;
      const meta = { name: name(key), ...(cfg.folder_id ? { parents: [cfg.folder_id] } : {}) };
      const existing = await findId(key);
      const init = await api(existing
        ? `https://www.googleapis.com/upload/drive/v3/files/${existing}?uploadType=resumable`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
        method: existing ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json', 'x-upload-content-length': String(size) },
        body: JSON.stringify(existing ? { name: meta.name } : meta),
      });
      const loc = init.headers.get('location');
      const CH = 32 * 1024 * 1024;
      const fd = fs.openSync(file, 'r');
      const started = Date.now();
      try {
        for (let off = 0; off < size || size === 0; off += CH) {
          const len = Math.min(CH, size - off);
          await pace(cfg, off, started);
          const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, off);
          const r = await fetch(loc, { method: 'PUT', headers: { 'content-length': String(len), 'content-range': size ? `bytes ${off}-${off + len - 1}/${size}` : 'bytes */0' }, body: buf });
          if (![200, 201, 308].includes(r.status)) throw new Error(`Drive upload failed ${r.status}: ${(await r.text()).slice(0, 200)}`);
          if (size === 0) break;
        }
      } finally { fs.closeSync(fd); }
    },
    async getStream(key) {
      const id = await findId(key);
      if (!id) throw new Error('File not found on Google Drive: ' + key);
      const r = await api(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
      return Readable.fromWeb(r.body);
    },
    async get(key, file) { await streamToFile(await this.getStream(key), file); },
    async del(key) { const id = await findId(key); if (id) await api(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE' }); },
    async exists(key) { return !!(await findId(key)); },
  };
}
