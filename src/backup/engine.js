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
import { compare } from './filters.js';
import { readOnlySql, parseList, includedTables } from '../drivers/common.js';

const sleep = (ms, signal) => new Promise((r, j) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('Cancelled')); }, { once: true });
});

async function uploadWithRetry(volume, file, key, ctx) {
  const delays = config.backup.uploadRetryDelays;
  for (let attempt = 0; ; attempt++) {
    const st = storageFor(volume);
    try { return (await st.put(file, key)) || {}; }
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
    // Engine logs (binlog, WAL, oplog) carry every table, so they cannot be replayed onto a partial dump.
    const only = includedTables(opts, p.database);
    if (only && method === 'native') throw new Error('A plan that backs up only some tables needs the delta strategy: engine logs always cover the whole database');
    const tmpOut = ctx.tmp('artifact');
    let meta = {};
    ctx.log('info', `Starting ${type} backup of ${p.database} (${method})`);
    if (only) ctx.log('info', `Backing up ${only.length} selected table(s): ${only.slice(0, 20).join(', ')}${only.length > 20 ? ', …' : ''}`);
    const res = await withConnection(p.server, p.ssh, ctx, (conn) => writeArtifact({
      outFile: tmpOut, compression: p.compression, compressionLevel: p.compression_level, encrypt: p.encrypted, encryptionKey: p.encryption_key || config.backup.encryptionKey,
      mode, reference,
      onProgress: (bytes) => progress?.({ bytes }),
      produce: async (out) => {
        if (method === 'snapshot') meta = await driver.snapshot(conn, p.database, out, ctx, opts);
        else if (method === 'native' && type === 'full') meta = await driver.native.full(conn, p.database, out, ctx, opts);
        else if (method === 'native') meta = await driver.native.increment(conn, p.database, { kind: type, parentMeta: p.chain.parent?.meta, baseMeta: p.chain.base?.meta }, out, ctx, opts);
        else meta = await driver.dump(conn, p.database, out, ctx, opts);
        meta = meta || {};
        // Snapshots (xtrabackup, pg_basebackup, SQL Server COPY_ONLY/.bacpac) copy everything: only dumps are partial.
        if (only && (method === 'dump' || method === 'delta' || meta.format === 'sql')) meta.tables = only;
        else if (only && method === 'snapshot') ctx.log('info', 'Snapshots copy the whole database: the table selection does not apply');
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
        const up = await uploadWithRetry(v, tmpOut, filename, ctx);
        if (sidecar) await uploadWithRetry(v, sidecar, filename + '.vbm', ctx);
        copies.push({ volume_id: v.id, path: filename, status: 'uploaded', immutable_until: up.immutable_until || null });
        if (up.immutable_until) ctx.log('info', `Copy on "${v.name}" is immutable until ${up.immutable_until}`);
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

/** Restore a chain into the target, then apply masking. Runs inside an open connection. */
async function restoreInto(p, driver, conn, ctx) {
  const m = await materialize(p.chain, ctx);
  const opts = { ...(p.options || {}), source_database: p.source_database };
  const target = p.chain[p.chain.length - 1];
  const selective = parseList(opts.tables).length > 0;
  if (opts.stop_at && !(m.kind === 'native' && driver.native?.pitr)) {
    ctx.log('warn', 'This restore point has no engine log to stop inside: restoring the whole restore point');
    delete opts.stop_at;
  }
  // A partial backup holds only some tables: dropping the target database would lose every other table. The dump
  // drops and recreates each table it contains, so the rest of the database is left as it is.
  if (target.meta?.tables?.length && opts.drop !== false) {
    ctx.log('info', `This backup holds ${target.meta.tables.length} selected table(s): replacing only those tables, the database is not dropped`);
    opts.drop = false;
  }
  ctx.log('info', `Restoring into ${p.server.name} / ${p.target_database}`);
  if (selective) {
    if (!driver.restoreSelected) throw new Error(`Table-level restore is not available for ${p.server.type}`);
    if (m.kind === 'native' && m.items.length > 1) throw new Error('Table-level restore cannot replay engine logs: pick a full or delta restore point, or restore the whole chain into a new database');
    await driver.restoreSelected(conn, p.target_database, m.kind === 'native' ? m.items[0].file : m.rawFile, ctx, { ...opts, drop: false }, target.meta || {});
  } else if (m.kind === 'snapshot') await driver.restoreSnapshot(conn, p.target_database, m.rawFile, ctx, opts, target.meta || {});
  else if (m.kind === 'native') {
    if (driver.native.requiresSameName && m.items.length > 1 && p.source_database !== p.target_database) {
      throw new Error(`Native ${p.server.type} chains replay logs that reference the original database name: restore into "${p.source_database}" (or use the delta strategy for renames).`);
    }
    await driver.native.restoreChain(conn, p.target_database, m.items, ctx, opts);
  } else await driver.restore(conn, p.target_database, m.rawFile, ctx, opts, target.meta || {});
  if (opts.mask?.length) {
    if (!driver.mask) throw new Error(`Masking is not available for ${p.server.type}`);
    ctx.log('info', `Applying ${opts.mask.length} masking rule(s)`);
    await driver.mask(conn, p.target_database, opts.mask, ctx);
  }
  return target;
}

export async function executeRestore(p, { log, signal } = {}) {
  const ctx = makeCtx({ log, signal });
  const started = Date.now();
  const driver = driverFor(p.server.type);
  try {
    const target = await withConnection(p.server, p.ssh, ctx, (conn) => restoreInto(p, driver, conn, ctx));
    ctx.log('info', 'Restore completed');
    await hook(p.hooks?.post_restore, {
      RESTORE_SERVER_NAME: p.server.name, RESTORE_DATABASE_NAME: p.target_database, RESTORE_SOURCE_DATABASE: p.source_database,
      RESTORE_BACKUP_TYPE: target.backup_type, BACKUP_FILENAME: target.filename,
    }, ctx, 'post-restore');
    return { duration_ms: Date.now() - started };
  } finally { ctx.cleanup(); }
}

/** Evaluate drill checks against a freshly restored database. */
export async function runChecks(driver, conn, db, checks, ctx, { pointAgeHours } = {}) {
  const results = [];
  const add = (name, ok, detail) => { results.push({ name, ok, detail }); ctx.log(ok ? 'info' : 'error', `${ok ? '✓' : '✗'} ${name}: ${detail}`); };
  for (const c of checks || []) {
    try {
      if (c.kind === 'max_age_hours') {
        const max = Number(c.value);
        add(`Restore point at most ${max} h old`, pointAgeHours <= max, `${pointAgeHours.toFixed(1)} h old`);
      } else if (c.kind === 'min_tables') {
        if (!driver.listTables) throw new Error('This engine cannot list tables');
        const n = (await driver.listTables(conn, db, ctx)).length;
        add(`At least ${c.value} table(s)`, n >= Number(c.value), `${n} found`);
      } else if (c.kind === 'query') {
        if (!driver.query) throw new Error('This engine has no query support');
        if (['mysql', 'mariadb', 'postgres', 'sqlite', 'mssql'].includes(conn.type) && !readOnlySql(c.sql)) throw new Error('Checks must be read-only (SELECT …)');
        const r = await driver.query(conn, db, c.sql, ctx);
        const actual = r.rows?.[0]?.[0] ?? null;
        add(c.name || c.sql, compare(actual, c.op || 'nonempty', c.value), `got ${actual === null ? 'NULL' : JSON.stringify(actual)}${c.op && c.op !== 'nonempty' ? `, expected ${c.op} ${c.value}` : ''}`);
      } else throw new Error('Unknown check ' + c.kind);
    } catch (e) { add(c.name || c.sql || c.kind, false, e.message); }
  }
  return results;
}

/**
 * Restore drill: restore into a scratch target, run checks, drop the scratch copy.
 * Returns a report; check failures do not throw (the caller marks the drill failed).
 */
export async function executeDrill(p, { log, signal } = {}) {
  const ctx = makeCtx({ log, signal });
  const started = Date.now();
  const driver = driverFor(p.server.type);
  const report = { passed: false, checks: [], tables: [], restore_point: p.point, duration_ms: 0 };
  try {
    await withConnection(p.server, p.ssh, ctx, async (conn) => {
      let restored = false;
      try {
        await restoreInto(p, driver, conn, ctx);
        restored = true;
        report.checks.push({ name: 'Restore completed', ok: true, detail: `${p.chain.length} artifact(s), checksums verified` });
        if (driver.rowCounts) {
          try { report.tables = await driver.rowCounts(conn, p.target_database, ctx); } catch (e) { ctx.log('warn', 'Row counts unavailable: ' + e.message); }
          if (report.tables.length) ctx.log('info', `Restored ${report.tables.length} table(s), ${report.tables.reduce((a, t) => a + (t.rows || 0), 0)} rows`);
        }
        const ageH = (Date.now() - Date.parse(p.point.created_at)) / 3600000;
        report.checks.push(...(await runChecks(driver, conn, p.target_database, p.checks, ctx, { pointAgeHours: ageH })));
      } catch (e) {
        report.checks.push({ name: restored ? 'Checks' : 'Restore completed', ok: false, detail: e.message });
        ctx.log('error', e.message);
      } finally {
        if (p.drop_after !== false && driver.dropDatabase) {
          try { ctx.log('info', `Dropping drill target ${p.target_database}`); await driver.dropDatabase(conn, p.target_database, ctx); }
          catch (e) { ctx.log('warn', 'Could not drop the drill target: ' + e.message); }
        }
      }
    });
    report.passed = report.checks.length > 0 && report.checks.every((c) => c.ok);
    report.duration_ms = Date.now() - started;
    ctx.log(report.passed ? 'info' : 'error', `Drill ${report.passed ? 'passed' : 'FAILED'}: ${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks passed`);
    return report;
  } finally { ctx.cleanup(); }
}

/** Copy existing artifacts to more volumes (replicas, repairs). Server-side: needs every volume's credentials. */
export async function executeReplicate(items, { log, signal } = {}) {
  const ctx = makeCtx({ log, signal });
  const results = [];
  try {
    for (const it of items) {
      if (signal?.aborted) throw new Error('Cancelled');
      const local = ctx.tmp('replica'); const side = ctx.tmp('replica.vbm');
      try {
        await fetchCopy(it.snapshot, local, ctx);
        let hasSide = false;
        if (it.snapshot.meta?.has_manifest) { try { await fetchCopy(it.snapshot, side, ctx, '.vbm'); hasSide = true; } catch (e) { ctx.log('warn', 'Manifest sidecar unavailable: ' + e.message); } }
        const path_ = it.snapshot.filename;
        for (const v of it.volumes) {
          try {
            ctx.log('info', `Copying ${path_} to "${v.name}"`);
            const up = await uploadWithRetry(v, local, path_, ctx);
            if (hasSide) await uploadWithRetry(v, side, path_ + '.vbm', ctx);
            results.push({ snapshot_id: it.snapshot.id, volume_id: v.id, path: path_, status: 'uploaded', immutable_until: up.immutable_until || null });
          } catch (e) {
            if (e.message === 'Cancelled') throw e;
            ctx.log('error', `Copy to "${v.name}" failed: ${e.message}`);
            results.push({ snapshot_id: it.snapshot.id, volume_id: v.id, path: path_, status: 'failed', error: e.message });
          }
        }
      } catch (e) {
        if (e.message === 'Cancelled') throw e;
        ctx.log('error', `${it.snapshot.filename}: ${e.message}`);
        for (const v of it.volumes) results.push({ snapshot_id: it.snapshot.id, volume_id: v.id, path: it.snapshot.filename, status: 'failed', error: e.message });
      } finally { fs.rmSync(local, { force: true }); fs.rmSync(side, { force: true }); }
    }
    return results;
  } finally { ctx.cleanup(); }
}

/** Build a downloadable raw (restorable) file of a restore point. Caller must cleanup ctx. */
export async function materializeToFile(chain, ctx) {
  const m = await materialize(chain, ctx);
  return m.rawFile;
}
