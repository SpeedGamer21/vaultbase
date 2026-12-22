// Backup/restore executor. Pure: takes a self-contained payload, returns a result. Runs in the
// server's worker or inside a remote agent, so it never touches the Vaultbase database.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { driverFor, withConnection, makeCtx } from '../drivers/index.js';
import { storageFor } from '../storage/index.js';
import { runShell } from '../proc.js';
import {
  writeArtifact, decodeArtifact, reconstruct, compressionExt, writeManifestFile, readManifestFile,
} from './artifact.js';

const sleep = (ms, signal) => new Promise((r, j) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('Cancelled')); }, { once: true });
});

async function uploadWithRetry(volume, file, key, ctx) {
  const delays = config.backup.uploadRetryDelays;
  for (let attempt = 0; ; attempt++) {
    const st = storageFor(volume);
    try { await st.put(file, key); return; }
    catch (e) {
      if (attempt >= delays.length || ctx.signal?.aborted) throw e;
      ctx.log('warn', `Upload to "${volume.name}" failed (${e.message}); retrying in ${delays[attempt]}s`);
      await sleep(delays[attempt] * 1000, ctx.signal);
    } finally { await st.close?.(); }
  }
}

/** Download the first reachable copy of a snapshot artifact (or its sidecar) to a local file. */
async function fetchCopy(snap, localFile, ctx, suffix = '') {
  let lastErr = null;
  for (const c of snap.copies || []) {
    if (!c.volume || c.status !== 'uploaded') continue;
    const st = storageFor(c.volume);
    try { await st.get(c.path + suffix, localFile); return c; }
    catch (e) { lastErr = e; ctx.log('warn', `Copy on "${c.volume.name}" unavailable: ${e.message}`); }
    finally { await st.close?.(); }
  }
  throw new Error(`No reachable copy of ${snap.filename}${suffix}${lastErr ? ': ' + lastErr.message : ''}`);
}

async function hook(script, env, ctx, label) {
  if (!script?.trim()) return;
  ctx.log('info', `Running ${label} hook`);
  try {
    const r = await runShell(script, env, { log: (lvl, m) => ctx.log('info', '[hook] ' + m), signal: ctx.signal });
    if (r.stdout.trim()) ctx.log('info', '[hook] ' + r.stdout.trim());
  } catch (e) { ctx.log('warn', `${label} hook failed (ignored): ${e.message}`); }
}

/** Collect the chunk hashes already stored in the reference chain (delta strategy). */
async function referenceSet(refs, ctx) {
  const set = new Set();
  for (const s of refs) {
    const f = ctx.tmp('ref.vbm');
    await fetchCopy(s, f, ctx, '.vbm');
    for (const [h] of readManifestFile(f).chunks) set.add(h);
    fs.rmSync(f, { force: true });
  }
  return set;
}

export async function executeBackup(p, { log, signal, progress } = {}) {
  const ctx = makeCtx({ log, signal });
  const started = Date.now();
  const driver = driverFor(p.server.type);
  const hookEnv = {
    BACKUP_SERVER_ID: p.server.id, BACKUP_SERVER_NAME: p.server.name, BACKUP_DATABASE_NAME: p.database,
    BACKUP_DATABASE_TYPE: p.server.type, BACKUP_TYPE: p.backup_type, BACKUP_STRATEGY: p.strategy,
  };
  try {
    await hook(p.hooks?.pre_backup, hookEnv, ctx, 'pre-backup');
    const type = p.backup_type;
    let method, mode = 'full', reference, extOverride = null;
    if (type === 'snapshot') method = 'snapshot';
    else if (type === 'full') method = p.strategy === 'native' && driver.native ? 'native' : 'dump';
    else if (p.strategy === 'native') {
      if (!driver.native) throw new Error(`${p.server.type} has no native ${type} mechanism: use the delta strategy`);
      method = 'native';
    } else {
      method = 'delta'; mode = 'delta'; extOverride = '.vbkd';
      const refs = type === 'differential' ? [p.chain.base] : p.chain.refs;
      ctx.log('info', `${type === 'differential' ? 'Differential' : 'Incremental'} against ${refs.length} reference backup(s): loading chunk manifests`);
      reference = await referenceSet(refs, ctx);
      ctx.log('info', `${reference.size} known chunks`);
    }

    const opts = { ...(p.plan_options || {}) };
    const tmpOut = ctx.tmp('artifact');
    let meta = {};
    ctx.log('info', `Starting ${type} backup of ${p.database} (${method})`);
    const res = await withConnection(p.server, p.ssh, ctx, (conn) => writeArtifact({
      outFile: tmpOut, compression: p.compression, encrypt: p.encrypted, encryptionKey: p.encryption_key || config.backup.encryptionKey,
      mode, reference,
      onProgress: (bytes) => progress?.({ bytes }),
      produce: async (out) => {
        if (method === 'snapshot') meta = await driver.snapshot(conn, p.database, out, ctx, opts);
        else if (method === 'native' && type === 'full') meta = await driver.native.full(conn, p.database, out, ctx, opts);
        else if (method === 'native') meta = await driver.native.increment(conn, p.database, { kind: type, parentMeta: p.chain.parent?.meta, baseMeta: p.chain.base?.meta }, out, ctx, opts);
        else meta = await driver.dump(conn, p.database, out, ctx, opts);
        meta = meta || {};
        if (!extOverride) extOverride = meta.ext || driver.ext(conn);
      },
    }));

    const filename = `${p.key_base}${extOverride}${compressionExt(p.compression)}${p.encrypted ? '.enc' : ''}`;
    if (mode === 'delta') {
      const pct = res.rawSize ? ((res.stats.storedBytes / res.rawSize) * 100).toFixed(1) : '0';
      ctx.log('info', `Delta: stored ${res.stats.storedChunks}/${res.stats.chunks} chunks (${pct}% of ${res.rawSize} raw bytes)`);
    }
    ctx.log('info', `Artifact ready: ${res.size} bytes (raw ${res.rawSize}), sha256 ${res.checksum.slice(0, 16)}…`);
    let sidecar = null;
    if (method === 'dump' || method === 'delta') { sidecar = ctx.tmp('manifest.vbm'); writeManifestFile(res.manifest, sidecar); }

    const copies = [];
    for (const v of p.volumes) {
      if (signal?.aborted) throw new Error('Cancelled');
      try {
        ctx.log('info', `Uploading to volume "${v.name}" (${v.type})`);
        await uploadWithRetry(v, tmpOut, filename, ctx);
        if (sidecar) await uploadWithRetry(v, sidecar, filename + '.vbm', ctx);
        copies.push({ volume_id: v.id, path: filename, status: 'uploaded' });
      } catch (e) {
        if (e.message === 'Cancelled') throw e;
        ctx.log('error', `Upload to "${v.name}" failed: ${e.message}`);
        copies.push({ volume_id: v.id, path: filename, status: 'failed', error: e.message });
      }
    }
    if (!copies.some((c) => c.status === 'uploaded')) throw new Error('Backup could not be stored on any volume');

    const result = {
      filename, size: res.size, raw_size: res.rawSize, checksum: res.checksum, method,
      meta: { ...meta, raw_sha256: res.manifest.rawSha256, stats: res.stats, has_manifest: !!sidecar },
      copies, duration_ms: Date.now() - started,
    };
    await hook(p.hooks?.post_backup, {
      ...hookEnv, BACKUP_FILENAME: filename, BACKUP_FILE_SIZE: String(res.size), BACKUP_CHECKSUM: res.checksum,
      BACKUP_VOLUME_NAME: p.volumes.map((v) => v.name).join(','),
    }, ctx, 'post-backup');
    return result;
  } finally { ctx.cleanup(); }
}

/**
 * Download + decode a chain and produce the raw file for the last element.
 * Returns {kind, items[{file, meta, backup_type, method}], rawFile}
 */
export async function materialize(chain, ctx) {
  const items = [];
  for (const [i, s] of chain.entries()) {
    const enc = ctx.tmp(`a${i}`), raw = ctx.tmp(`r${i}`);
    ctx.log('info', `Downloading ${s.backup_type} ${path.basename(s.filename)} (${s.size} bytes)`);
    await fetchCopy(s, enc, ctx);
    await decodeArtifact(enc, raw, { compression: s.compression, encrypted: s.encrypted, encryptionKey: s.encryption_key || config.backup.encryptionKey, checksum: s.checksum });
    fs.rmSync(enc, { force: true });
    items.push({ file: raw, meta: s.meta || {}, backup_type: s.backup_type, method: s.method });
  }
  const target = items[items.length - 1];
  if (target.method === 'delta') {
    ctx.log('info', `Reconstructing dump from full + ${items.length - 1} delta artifact(s)`);
    const out = ctx.tmp('reconstructed');
    await reconstruct(items[0].file, items.slice(1).map((x) => x.file), out);
    return { kind: 'logical', items, rawFile: out };
  }
  if (target.method === 'native') return { kind: 'native', items, rawFile: target.file };
  if (target.method === 'snapshot') return { kind: 'snapshot', items, rawFile: target.file };
  return { kind: 'logical', items, rawFile: target.file };
}

export async function executeRestore(p, { log, signal } = {}) {
  const ctx = makeCtx({ log, signal });
  const started = Date.now();
  const driver = driverFor(p.server.type);
  try {
    const m = await materialize(p.chain, ctx);
    const opts = { ...(p.options || {}), source_database: p.source_database };
    const target = p.chain[p.chain.length - 1];
    await withConnection(p.server, p.ssh, ctx, async (conn) => {
      ctx.log('info', `Restoring into ${p.server.name} / ${p.target_database}`);
      if (m.kind === 'snapshot') await driver.restoreSnapshot(conn, p.target_database, m.rawFile, ctx, opts, target.meta || {});
      else if (m.kind === 'native') {
        if (driver.native.requiresSameName && m.items.length > 1 && p.source_database !== p.target_database) {
          throw new Error(`Native ${p.server.type} chains replay logs that reference the original database name: restore into "${p.source_database}" (or use the delta strategy for renames).`);
        }
        await driver.native.restoreChain(conn, p.target_database, m.items, ctx, opts);
      } else await driver.restore(conn, p.target_database, m.rawFile, ctx, opts, target.meta || {});
    });
    ctx.log('info', 'Restore completed');
    await hook(p.hooks?.post_restore, {
      RESTORE_SERVER_NAME: p.server.name, RESTORE_DATABASE_NAME: p.target_database, RESTORE_SOURCE_DATABASE: p.source_database,
      RESTORE_BACKUP_TYPE: target.backup_type, BACKUP_FILENAME: target.filename,
    }, ctx, 'post-restore');
    return { duration_ms: Date.now() - started };
  } finally { ctx.cleanup(); }
}

/** Build a downloadable raw (restorable) file of a restore point. Caller must cleanup ctx. */
export async function materializeToFile(chain, ctx) {
  const m = await materialize(chain, ctx);
  return m.rawFile;
}
