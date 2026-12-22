import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { config } from './config.js';

function keyBytes(k) {
  if (k.startsWith('base64:')) return Buffer.from(k.slice(7), 'base64');
  return Buffer.from(k, 'utf8');
}
const deriveSecretKey = (k) => crypto.createHash('sha256').update(keyBytes(k)).digest();
const KEY = deriveSecretKey(config.appKey);
const OLD_KEYS = config.previousKeys.map(deriveSecretKey);

/** Encrypt any JSON-serialisable value for storage at rest (AES-256-GCM). */
export function seal(value) {
  if (value === undefined || value === null) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function unseal(blob) {
  if (!blob) return null;
  if (!blob.startsWith('v1:')) throw new Error('Unknown secret format');
  const raw = Buffer.from(blob.slice(3), 'base64');
  const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), ct = raw.subarray(28);
  for (const key of [KEY, ...OLD_KEYS]) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'));
    } catch { /* try next key */ }
  }
  throw new Error('Unable to decrypt secret: APP_KEY changed? Add the old key to APP_PREVIOUS_KEYS.');
}

// ---------- passwords ----------
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  if (!stored || typeof pw !== 'string' || !pw) return false;
  const [alg, s, h] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(h, 'base64');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- ULID ----------
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = 0, lastRand = null;
export function ulid() {
  let now = Date.now();
  let rand;
  if (now === lastTime && lastRand) {
    rand = Buffer.from(lastRand);
    for (let i = rand.length - 1; i >= 0; i--) { if (rand[i] < 255) { rand[i]++; break; } rand[i] = 0; }
  } else rand = crypto.randomBytes(10);
  lastTime = now; lastRand = rand;
  let t = '';
  for (let i = 0; i < 10; i++) { t = B32[now % 32] + t; now = Math.floor(now / 32); }
  let r = '', bits = 0, val = 0;
  for (const b of rand) { val = (val << 8) | b; bits += 8; while (bits >= 5) { r += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return t + r.slice(0, 16);
}

// ---------- TOTP (RFC 6238) ----------
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += BASE32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += BASE32[(val << (5 - bits)) & 31];
  return out;
}
export function base32Decode(str) {
  const s = str.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0, val = 0; const out = [];
  for (const ch of s) { const i = BASE32.indexOf(ch); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export const generateTotpSecret = () => base32Encode(crypto.randomBytes(20));
export function totp(secret, t = Date.now(), step = 30, digits = 6) {
  const counter = Math.floor(t / 1000 / step);
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits).toString();
  return code.padStart(digits, '0');
}
export function verifyTotp(secret, code, window = 1) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return false;
  for (let w = -window; w <= window; w++) if (safeEqual(totp(secret, Date.now() + w * 30000), c)) return true;
  return false;
}

// ---------- Backup file encryption (streaming AES-256-GCM) ----------
// Layout: "VBENC1" | salt(16) | iv(12) | ciphertext | tag(16)
const MAGIC = Buffer.from('VBENC1');
const fileKey = (salt, keyMaterial) => Buffer.from(crypto.hkdfSync('sha256', keyBytes(keyMaterial), salt, 'vaultbase-backup', 32));

export function createEncryptStream(keyMaterial = config.backup.encryptionKey) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fileKey(salt, keyMaterial), iv);
  let headerSent = false;
  return new Transform({
    transform(chunk, _e, cb) {
      if (!headerSent) { this.push(Buffer.concat([MAGIC, salt, iv])); headerSent = true; }
      cb(null, cipher.update(chunk));
    },
    flush(cb) {
      if (!headerSent) this.push(Buffer.concat([MAGIC, salt, iv]));
      this.push(cipher.final());
      this.push(cipher.getAuthTag());
      cb();
    },
  });
}

export function createDecryptStream(keyMaterial = config.backup.encryptionKey) {
  let header = Buffer.alloc(0), decipher = null, tail = Buffer.alloc(0);
  const HL = MAGIC.length + 28;
  return new Transform({
    transform(chunk, _e, cb) {
      try {
        if (!decipher) {
          header = Buffer.concat([header, chunk]);
          if (header.length < HL) return cb();
          if (!header.subarray(0, MAGIC.length).equals(MAGIC)) return cb(new Error('Not a Vaultbase encrypted file'));
          const salt = header.subarray(6, 22), iv = header.subarray(22, 34);
          decipher = crypto.createDecipheriv('aes-256-gcm', fileKey(salt, keyMaterial), iv);
          chunk = header.subarray(HL);
        }
        const data = Buffer.concat([tail, chunk]);
        if (data.length <= 16) { tail = data; return cb(); }
        tail = data.subarray(data.length - 16);
        cb(null, decipher.update(data.subarray(0, data.length - 16)));
      } catch (e) { cb(e); }
    },
    flush(cb) {
      try {
        if (!decipher) return cb(new Error('Encrypted file truncated'));
        decipher.setAuthTag(tail);
        this.push(decipher.final());
        cb();
      } catch { cb(new Error('Backup decryption failed: wrong BACKUP_ENCRYPTION_KEY or corrupted file')); }
    },
  });
}
