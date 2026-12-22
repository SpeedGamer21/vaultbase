// Artifact pipeline: raw dump stream → (chunk manifest | delta container) → compression → encryption → file.
//
// Delta strategy (incremental / differential for every engine):
//   The native dump is split with content-defined chunking (Gear rolling hash) so inserts/deletes only
//   disturb the chunks around them. A full backup stays a plain, standard dump file; its chunk manifest is
//   stored next to it (.vbm sidecar). An incremental/differential artifact is a "VBKD1" container that
//   holds only the chunks missing from its reference set plus the complete ordered manifest, so the exact
//   dump can be rebuilt byte-for-byte from base + chain.
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Transform, PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createEncryptStream, createDecryptStream } from '../crypto.js';

// ---------- Content-defined chunking ----------
// Cut when the top 18 bits of the gear hash are zero (high bits cover the widest 32-byte window).
export const CDC = { id: 'gear-v1-256k', min: 64 * 1024, mask: (((1 << 18) - 1) << 14) >>> 0, max: 1024 * 1024 };
const GEAR = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) t[i] = crypto.createHash('sha256').update('vaultbase-gear-' + i).digest().readUInt32BE(0);
  return t;
})();

export class Chunker {
  constructor(onChunk) { this.onChunk = onChunk; this.parts = []; this.len = 0; this.h = 0; }
  push(buf) {
    let h = this.h, len = this.len, start = 0;
    const { min, mask, max } = CDC;
    for (let i = 0; i < buf.length; i++) {
      h = ((h << 1) + GEAR[buf[i]]) >>> 0;
      len++;
      if ((len >= min && (h & mask) === 0) || len >= max) {
        this.parts.push(buf.subarray(start, i + 1));
        const data = this.parts.length === 1 ? Buffer.from(this.parts[0]) : Buffer.concat(this.parts);
        this.parts = []; start = i + 1; len = 0; h = 0;
        this.onChunk(data);
      }
    }
    if (start < buf.length) this.parts.push(Buffer.from(buf.subarray(start)));
    this.h = h; this.len = len;
  }
  end() {
    if (this.parts.length) { const d = Buffer.concat(this.parts); this.parts = []; this.onChunk(d); }
    this.len = 0; this.h = 0;
  }
}

const hashHex = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ---------- Compression ----------
export const COMPRESSION_LEVELS = Object.assign(Object.create(null), { gzip: { min: 1, max: 9, default: 6 }, zstd: { min: 1, max: 19, default: 6 } });
export function compressor(kind, level) {
  const lv = (k) => { const r = COMPRESSION_LEVELS[k]; const n = Number(level); return Number.isInteger(n) && n >= r.min && n <= r.max ? n : r.default; };
  if (kind === 'gzip') return zlib.createGzip({ level: lv('gzip') });
  if (kind === 'zstd') {
    if (!zlib.createZstdCompress) throw new Error('zstd needs Node.js >= 22.15');
    return zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: lv('zstd') } });
  }
  return new PassThrough();
}
export function decompressor(kind) {
  if (kind === 'gzip') return zlib.createGunzip();
  if (kind === 'zstd') return zlib.createZstdDecompress();
  return new PassThrough();
}
export const compressionExt = (kind) => ({ gzip: '.gz', zstd: '.zst' })[kind] || '';

class HashCount extends Transform {
  constructor() { super(); this.hash = crypto.createHash('sha256'); this.size = 0; }
  _transform(c, _e, cb) { this.hash.update(c); this.size += c.length; cb(null, c); }
}

/**
 * Write an artifact.
 * produce(writable) must write the raw dump into `writable` and resolve when done (without ending it).
 * mode: 'full' (passthrough + manifest) | 'delta' (container with chunks not in `reference`)
 */
export async function writeArtifact({ produce, outFile, compression = 'gzip', compressionLevel, encrypt = false, encryptionKey, mode = 'full', reference = new Set(), onProgress }) {
  const manifest = { cdc: CDC.id, rawSize: 0, rawSha256: null, chunks: [] };
  const rawHash = crypto.createHash('sha256');
  let storedChunks = 0, storedBytes = 0, lastProgress = 0;
  const written = new Set();

  const processor = new Transform({
    transform(chunk, _e, cb) {
      rawHash.update(chunk); manifest.rawSize += chunk.length;
      if (onProgress && manifest.rawSize - lastProgress > 8 * 1024 * 1024) { lastProgress = manifest.rawSize; onProgress(manifest.rawSize); }
      chunker.push(chunk);
      cb(null, mode === 'full' ? chunk : undefined);
    },
    flush(cb) {
      chunker.end();
      manifest.rawSha256 = rawHash.digest('hex');
      if (mode === 'delta') {
        const json = Buffer.from(JSON.stringify(manifest));
        const len = Buffer.alloc(4); len.writeUInt32BE(json.length);
        this.push(Buffer.concat([Buffer.from('T'), json, len, Buffer.from('VBKE')]));
      }
      cb();
    },
  });
  const chunker = new Chunker((data) => {
    const h = hashHex(data);
    manifest.chunks.push([h, data.length]);
    if (mode === 'delta' && !reference.has(h) && !written.has(h)) {
      written.add(h); storedChunks++; storedBytes += data.length;
      const head = Buffer.alloc(37); head.write('C', 0); Buffer.from(h, 'hex').copy(head, 1); head.writeUInt32BE(data.length, 33);
      processor.push(head); processor.push(data);
    }
  });
  if (mode === 'delta') processor.push(Buffer.from('VBKD1\n'));

  const raw = new PassThrough({ highWaterMark: 1024 * 1024 });
  const counter = new HashCount();
  const stages = [raw, processor, compressor(compression, compressionLevel)];
  if (encrypt) stages.push(createEncryptStream(encryptionKey));
  stages.push(counter, fs.createWriteStream(outFile));
  const done = pipeline(...stages);
  try {
    await produce(raw);
    raw.end();
  } catch (e) {
    raw.destroy(e);
    await done.catch(() => {});
    throw e;
  }
  await done;
  return {
    size: counter.size, checksum: counter.hash.digest('hex'), rawSize: manifest.rawSize, manifest,
    stats: { chunks: manifest.chunks.length, storedChunks: mode === 'delta' ? storedChunks : manifest.chunks.length, storedBytes: mode === 'delta' ? storedBytes : manifest.rawSize },
  };
}

/** Decode an artifact file (decrypt + decompress) to a raw file. Verifies checksum when given. */
export async function decodeArtifact(inFile, outFile, { compression, encrypted, encryptionKey, checksum }) {
  if (checksum) {
    const h = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(inFile), new Writable({ write(c, _e, cb) { h.update(c); cb(); } }));
    if (h.digest('hex') !== checksum) throw new Error(`Checksum mismatch for ${inFile}: file corrupted`);
  }
  const stages = [fs.createReadStream(inFile)];
  if (encrypted) stages.push(createDecryptStream(encryptionKey));
  stages.push(decompressor(compression), fs.createWriteStream(outFile));
  await pipeline(...stages);
}

export async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), new Writable({ write(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}

// ---------- Manifests (sidecars) ----------
export const writeManifestFile = (manifest, file) => fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(manifest)));
export const readManifestFile = (file) => JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));

/** Manifest of a raw file computed by chunking it (used for a full's base when sidecar is unavailable). */
export async function manifestOfFile(file, onChunk) {
  const manifest = { cdc: CDC.id, rawSize: 0, chunks: [] };
  let off = 0;
  const ch = new Chunker((d) => { const h = hashHex(d); manifest.chunks.push([h, d.length]); onChunk?.(h, off, d.length); off += d.length; });
  for await (const buf of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) { ch.push(buf); manifest.rawSize += buf.length; }
  ch.end();
  return manifest;
}

/** Parse a decoded VBKD1 container: returns {manifest, records: Map(hash → {offset,len})}. */
export function parseContainer(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(8); fs.readSync(fd, tail, 0, 8, size - 8);
    if (tail.subarray(4).toString() !== 'VBKE') throw new Error('Invalid delta container (no trailer)');
    const jlen = tail.readUInt32BE(0);
    const jbuf = Buffer.alloc(jlen); fs.readSync(fd, jbuf, 0, jlen, size - 8 - jlen);
    const manifest = JSON.parse(jbuf.toString('utf8'));
    const head = Buffer.alloc(6); fs.readSync(fd, head, 0, 6, 0);
    if (head.toString() !== 'VBKD1\n') throw new Error('Invalid delta container header');
    const records = new Map();
    let pos = 6; const rh = Buffer.alloc(37);
    const end = size - 8 - jlen - 1;
    while (pos < end) {
      fs.readSync(fd, rh, 0, 37, pos);
      if (rh[0] !== 0x43) throw new Error('Corrupt delta container at ' + pos);
      const h = rh.subarray(1, 33).toString('hex'); const len = rh.readUInt32BE(33);
      records.set(h, { offset: pos + 37, len });
      pos += 37 + len;
    }
    return { manifest, records };
  } finally { fs.closeSync(fd); }
}

/**
 * Rebuild the raw dump of a delta restore point.
 * baseRawFile: decoded full dump; deltaRawFiles: decoded containers in chain order (last = target).
 */
export async function reconstruct(baseRawFile, deltaRawFiles, outFile) {
  const sources = [];
  const index = new Map();
  const baseFd = fs.openSync(baseRawFile, 'r'); sources.push(baseFd);
  await manifestOfFile(baseRawFile, (h, off, len) => { if (!index.has(h)) index.set(h, { fd: baseFd, offset: off, len }); });
  let target = null;
  for (const f of deltaRawFiles) {
    const { manifest, records } = parseContainer(f);
    const fd = fs.openSync(f, 'r'); sources.push(fd);
    for (const [h, r] of records) index.set(h, { fd, ...r });
    target = manifest;
  }
  const out = fs.openSync(outFile, 'w');
  const total = crypto.createHash('sha256');
  try {
    let pos = 0;
    for (const [h, len] of target.chunks) {
      const src = index.get(h);
      if (!src) throw new Error(`Chain is missing chunk ${h.slice(0, 12)}…: an artifact of the chain is gone or corrupted`);
      const buf = Buffer.alloc(len); fs.readSync(src.fd, buf, 0, len, src.offset);
      if (hashHex(buf) !== h) throw new Error('Chunk hash mismatch during reconstruction');
      total.update(buf); fs.writeSync(out, buf, 0, len, pos); pos += len;
    }
  } finally { fs.closeSync(out); sources.forEach((fd) => fs.closeSync(fd)); }
  if (target.rawSha256 && total.digest('hex') !== target.rawSha256) throw new Error('Reconstructed dump checksum mismatch');
  return target;
}
