import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from '../proc.js';

export const splitFlags = (s) => (s ? String(s).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((a) => a.replace(/^["']|["']$/g, '')) || [] : []);
export const parseList = (s) => (Array.isArray(s) ? s : String(s || '').split(/[\n,]/)).map((x) => x.trim()).filter(Boolean).slice(0, 200);

// Table names go on the dump command line, and Windows caps a command line at 32,767 characters.
export const MAX_INCLUDED_TABLES = 1000;
const MAX_INCLUDED_CHARS = 20000;

/**
 * Tables a plan backs up from one database: plan option include_tables = { "<database>": ["t1", "schema.t2"] }.
 * Returns null when the whole database is backed up (no entry, or an empty one).
 */
export function includedTables(opts, db) {
  const list = opts?.include_tables?.[db];
  return Array.isArray(list) && list.length ? list : null;
}

/**
 * Validate and normalize include_tables for a plan: keeps only the plan's databases, drops empty entries and
 * duplicates. Returns the cleaned map, or null when no database is restricted. Throws an Error with a user message.
 */
export function normalizeIncludedTables(value, databases) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('include_tables must be an object: { "<database>": ["table", …] }');
  const out = {};
  for (const [db, list] of Object.entries(value)) {
    if (!databases.includes(db)) continue;
    if (!Array.isArray(list)) throw new Error(`include_tables["${db}"] must be a list of table names`);
    const names = [...new Set(list.map((t) => (typeof t === 'string' ? t.trim() : '')))];
    if (names.some((t) => !t || t.length > 255 || /[\0\r\n]/.test(t))) throw new Error(`include_tables["${db}"] has an empty or invalid table name`);
    if (names.length > MAX_INCLUDED_TABLES || names.join(' ').length > MAX_INCLUDED_CHARS) {
      throw new Error(`Too many tables selected in "${db}" (at most ${MAX_INCLUDED_TABLES}, ${MAX_INCLUDED_CHARS} characters in all): back up the whole database and exclude tables instead`);
    }
    if (names.length) out[db] = names;
  }
  return Object.keys(out).length ? out : null;
}

/** Copy a file into an (un-ended) writable, honouring backpressure. */
export async function pipeFileInto(file, out) {
  await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), async function* (src) {
    for await (const chunk of src) { if (!out.write(chunk)) await new Promise((r) => out.once('drain', r)); }
  });
}

/** Tar a directory into an un-ended writable using the system tar. */
export async function tarDirInto(dir, out, ctx) {
  await run('tar', ['-cf', '-', '-C', dir, '.'], { stdout: out, log: ctx.log, signal: ctx.signal });
}
export async function untar(file, dir, ctx) {
  fs.mkdirSync(dir, { recursive: true });
  await run('tar', ['-xf', file, '-C', dir], { log: ctx.log, signal: ctx.signal });
}

/** A stdout target that forwards to `out` and lets `sniff(buf)` inspect the first bytes. */
export function sniffingWriter(out, sniff, limit = 256 * 1024) {
  let seen = 0;
  return {
    write(d) { if (seen < limit) { sniff(d); seen += d.length; } return out.write(d); },
    once: (ev, fn) => out.once(ev, fn),
  };
}

/** Parse mysql --batch (TSV with escapes) or psql --csv output. */
export function parseTsv(text) {
  const lines = text.split('\n').filter((l) => l.length);
  const unesc = (v) => (v === 'NULL' ? null : v.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', '0': '\0', '\\': '\\' })[c] ?? c));
  const [head, ...rows] = lines;
  return { columns: head ? head.split('\t') : [], rows: rows.map((l) => l.split('\t').map(unesc)) };
}
export function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [columns = [], ...data] = rows;
  return { columns, rows: data };
}

export const tmpDir = (ctx, name) => { const d = ctx.tmp(name); fs.mkdirSync(d, { recursive: true }); return d; };
export const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* */ } };
export const ident = (s) => String(s).replace(/[^\w$.-]/g, '');
export const basename = (p) => path.basename(p);

/** True for statements that only read (data browser read-only mode and restore-drill checks). */
export const readOnlySql = (sql) => /^\s*(select|show|explain|describe|desc|with|pragma|values)\b/i.test(String(sql || ''));
