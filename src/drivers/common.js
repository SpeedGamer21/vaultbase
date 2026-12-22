import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from '../proc.js';

export const splitFlags = (s) => (s ? String(s).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((a) => a.replace(/^["']|["']$/g, '')) || [] : []);
export const parseList = (s) => (Array.isArray(s) ? s : String(s || '').split(/[\n,]/)).map((x) => x.trim()).filter(Boolean).slice(0, 200);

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
