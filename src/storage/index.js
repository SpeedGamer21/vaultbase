import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { ulid } from '../crypto.js';
import local from './local.js';
import s3 from './s3.js';
import sftp from './sftp.js';
import ftp from './ftp.js';
import azure from './azure.js';
import gdrive from './gdrive.js';
import smb from './smb.js';

const DRIVERS = { local, s3, sftp, ftp, azure, gdrive, smb };

/**
 * volume: {id, name, type, config, secret}
 * Returned adapter: put(localFile, key), get(key, localFile), getStream(key), del(key), exists(key), close()
 */
export function storageFor(volume) {
  const d = DRIVERS[volume.type];
  if (!d) throw new Error(`Unknown volume type ${volume.type}`);
  return d({ ...(volume.config || {}), ...(volume.secret || {}) });
}

export async function testVolume(volume) {
  const st = storageFor(volume);
  const key = `.vaultbase-test-${ulid()}.txt`;
  const tmp = path.join(config.tmpDir, key);
  const back = tmp + '.back';
  const body = 'vaultbase connection test ' + new Date().toISOString();
  fs.writeFileSync(tmp, body);
  try {
    const extra = (await st.check?.()) || null;
    // A locked test object could not be deleted again: test writes go without the lock.
    const plain = volume.type === 's3' ? storageFor({ ...volume, config: { ...(volume.config || {}), object_lock_mode: '' } }) : st;
    try {
      await plain.put(tmp, key);
      await plain.get(key, back);
      const got = fs.readFileSync(back, 'utf8');
      await plain.del(key);
      if (got !== body) throw new Error('Read-back content mismatch');
    } finally { if (plain !== st) await plain.close?.(); }
    return { ok: true, message: 'Write, read and delete succeeded' + (extra ? '. ' + extra : '') };
  } finally {
    fs.rmSync(tmp, { force: true }); fs.rmSync(back, { force: true });
    await st.close?.();
  }
}

export async function streamToFile(stream, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await pipeline(stream, fs.createWriteStream(file));
}
