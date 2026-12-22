import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultbase-unit-'));
const { writeArtifact, decodeArtifact, reconstruct, Chunker } = await import('../src/backup/artifact.js');
const { pointsToKeep } = await import('../src/jobs/service.js');
const { totp, verifyTotp, generateTotpSecret, seal, unseal } = await import('../src/crypto.js');
const dir = process.env.DATA_DIR;

const rand = (n, seed) => { const out = Buffer.alloc(n); let x = seed; for (let i = 0; i < n; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; out[i] = x >>> 24; } return out; };
const produceOf = (buf) => async (out) => { for (let i = 0; i < buf.length; i += 65536) if (!out.write(buf.subarray(i, i + 65536))) await new Promise((r) => out.once('drain', r)); };

test('chunker is deterministic and shift-resistant', () => {
  const data = rand(4 * 1024 * 1024, 7);
  const cuts = (buf, pieces = 1) => { const hs = []; const c = new Chunker((d) => hs.push(crypto.createHash('sha1').update(d).digest('hex'))); const step = Math.ceil(buf.length / pieces); for (let i = 0; i < buf.length; i += step) c.push(buf.subarray(i, i + step)); c.end(); return hs; };
  assert.deepEqual(cuts(data, 1), cuts(data, 37));
  const shifted = Buffer.concat([Buffer.from('inserted bytes at the start'), data]);
  const a = new Set(cuts(data)), b = cuts(shifted);
  assert.ok(b.filter((h) => a.has(h)).length >= b.length - 2, 'only the first chunk(s) should differ after an insert');
});

test('delta artifacts reconstruct byte-identical dumps (gzip+encryption)', async () => {
  const v1 = rand(3 * 1024 * 1024, 1);
  const v2 = Buffer.concat([v1.subarray(0, 1000000), Buffer.from('CHANGED'.repeat(100)), v1.subarray(1000000)]);
  const v3 = Buffer.concat([v2, rand(200000, 9)]);
  const f1 = path.join(dir, 'f1'), f2 = path.join(dir, 'f2'), f3 = path.join(dir, 'f3');
  const full = await writeArtifact({ produce: produceOf(v1), outFile: f1, compression: 'gzip', encrypt: true, mode: 'full' });
  const ref1 = new Set(full.manifest.chunks.map((c) => c[0]));
  const inc = await writeArtifact({ produce: produceOf(v2), outFile: f2, compression: 'gzip', encrypt: true, mode: 'delta', reference: ref1 });
  assert.ok(inc.stats.storedBytes < v2.length / 3, 'incremental stores a fraction');
  const ref2 = new Set([...ref1, ...inc.manifest.chunks.map((c) => c[0])]);
  const inc2 = await writeArtifact({ produce: produceOf(v3), outFile: f3, compression: 'zstd', encrypt: false, mode: 'delta', reference: ref2 });
  const r1 = f1 + '.raw', r2 = f2 + '.raw', r3 = f3 + '.raw', out = path.join(dir, 'out');
  await decodeArtifact(f1, r1, { compression: 'gzip', encrypted: true, checksum: full.checksum });
  await decodeArtifact(f2, r2, { compression: 'gzip', encrypted: true, checksum: inc.checksum });
  await decodeArtifact(f3, r3, { compression: 'zstd', encrypted: false });
  await reconstruct(r1, [r2, r3], out);
  assert.ok(fs.readFileSync(out).equals(v3));
  await reconstruct(r1, [r2], out);
  assert.ok(fs.readFileSync(out).equals(v2));
  await assert.rejects(decodeArtifact(f1, r1, { compression: 'gzip', encrypted: true, checksum: 'bad' }), /Checksum/);
});

test('GFS retention keeps one per day/week/month', () => {
  const day = 86400000, now = Date.parse('2026-12-22T12:00:00Z');
  const points = Array.from({ length: 120 }, (_, i) => ({ id: 'p' + i, created_at: new Date(now - i * day).toISOString() }));
  const keep = pointsToKeep(points, { mode: 'gfs', daily: 7, weekly: 4, monthly: 3 }, now);
  for (let i = 0; i < 7; i++) assert.ok(keep.has('p' + i));
  assert.ok(keep.size >= 7 && keep.size <= 14, 'size ' + keep.size);
  const simple = pointsToKeep(points, { mode: 'simple', days: 10 }, now);
  assert.equal(simple.size, 11);
});

test('TOTP and sealing', () => {
  const s = generateTotpSecret();
  assert.ok(verifyTotp(s, totp(s)));
  assert.ok(!verifyTotp(s, '000000') || totp(s) === '000000');
  assert.deepEqual(unseal(seal({ a: 1, b: 'x' })), { a: 1, b: 'x' });
});
