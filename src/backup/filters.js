// Pure, streaming transforms used at restore time. No database access: everything here is unit-tested.
import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';

async function* lines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'latin1', highWaterMark: 1024 * 1024 }), crlfDelay: Infinity });
  for await (const l of rl) yield l;
}
function writer(file) {
  const out = fs.createWriteStream(file, { encoding: 'latin1' });
  return {
    async line(s) { if (!out.write(s + '\n')) await once(out, 'drain'); },
    async end() { out.end(); await once(out, 'finish'); },
  };
}

// ---------------------------------------------------------------- MySQL binlog (mysqlbinlog text output)
// Event header: "#251222 12:03:41 server id 1  end_log_pos 318 ..." printed in the TZ of mysqlbinlog (UTC for
// slices Vaultbase produces). Stopping follows mysqlbinlog --stop-datetime: the first event at or after the stop
// time is excluded together with everything after it. A transaction cut in half is rolled back.
const BINLOG_HEADER = /^#(\d{2})(\d{2})(\d{2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+server id/;
export function binlogHeaderTime(line) {
  const m = BINLOG_HEADER.exec(line);
  if (!m) return null;
  const [, yy, mo, dd, hh, mi, ss] = m.map(Number);
  return Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss);
}

/** Copy a mysqlbinlog SQL slice up to (excluding) the first event at/after stopMs. Returns stats. */
export async function cutBinlogSql(inFile, outFile, stopMs) {
  const w = writer(outFile);
  let events = 0, kept = 0, cutAt = null;
  for await (const l of lines(inFile)) {
    const t = binlogHeaderTime(l);
    if (t !== null) {
      events++;
      if (t >= stopMs) { cutAt = t; break; }
      kept++;
    }
    await w.line(l);
  }
  if (cutAt !== null) {
    await w.line('ROLLBACK /* vaultbase point-in-time stop */ /*!*/;');
    await w.line('DELIMITER ;');
  }
  await w.end();
  return { events: cutAt === null ? events : events - 1, kept, stopped: cutAt !== null };
}

// ---------------------------------------------------------------- mysqldump table filter
const SECTION = /^-- (Table structure for table|Dumping data for table|Temporary (?:view|table) structure for view|Final view structure for view) `((?:[^`]|``)+)`/;
const OTHER_SECTION = /^-- Dumping (routines|events) for database/;
const FOOTER = /^\/\*!40103 SET TIME_ZONE=@OLD_TIME_ZONE \*\/;/;
const DDL_PREFIX = /^(DROP TABLE|CREATE TABLE|LOCK TABLES|INSERT INTO|REPLACE INTO|\/\*!40000 ALTER TABLE|\/\*!50001 (DROP VIEW|CREATE|VIEW|DROP TABLE))/;

const bq = (n) => '`' + n.replace(/`/g, '``') + '`';

/**
 * Keep only the sections of `tables` from a single-database mysqldump file.
 * suffix: when set, each kept table is renamed `name<suffix>` (constraints too, triggers dropped) so it can sit
 * next to the live table.
 */
export async function filterMysqlDump(inFile, outFile, tables, suffix = '') {
  const want = new Set(tables);
  const w = writer(outFile);
  let mode = 'header', name = null, inTrigger = false;
  const found = new Set();
  for await (const l of lines(inFile)) {
    if (mode !== 'footer') {
      const m = SECTION.exec(l);
      if (m) { name = m[2].replace(/``/g, '`'); mode = want.has(name) ? 'keep' : 'skip'; if (mode === 'keep') found.add(name); inTrigger = false; continue; }
      if (OTHER_SECTION.test(l)) { mode = 'skip'; continue; }
      if (FOOTER.test(l)) mode = 'footer';
    }
    if (mode === 'skip') continue;
    if (mode === 'keep' && suffix) {
      if (/^DELIMITER ;;/.test(l)) { inTrigger = true; continue; }
      if (inTrigger) { if (/^DELIMITER ;/.test(l)) inTrigger = false; continue; }
      let out = l;
      if (DDL_PREFIX.test(out)) out = out.replace(bq(name), bq(name + suffix));
      out = out.replace(/^(\s*CONSTRAINT )`((?:[^`]|``)+)`/, (_, a, c) => `${a}\`${c}${suffix}\``);
      await w.line(out);
      continue;
    }
    await w.line(l);
  }
  await w.end();
  return { found: [...found], missing: tables.filter((t) => !found.has(t)) };
}

// ---------------------------------------------------------------- PostgreSQL TOC / SQL helpers
const TOC_TYPES = ['MATERIALIZED VIEW DATA', 'MATERIALIZED VIEW', 'SEQUENCE OWNED BY', 'SEQUENCE SET', 'FK CONSTRAINT', 'TABLE DATA', 'ROW SECURITY',
  'TABLE', 'SEQUENCE', 'DEFAULT', 'CONSTRAINT', 'INDEX', 'TRIGGER', 'VIEW', 'COMMENT', 'POLICY', 'ACL', 'RULE'];

/** Parse one line of `pg_restore -l`. Returns {id, type, schema, name} or null for comments/unknown types. */
export function parseTocLine(line) {
  const m = /^(\d+);\s+\d+\s+\d+\s+(.*)$/.exec(line);
  if (!m) return null;
  const rest = m[2];
  const type = TOC_TYPES.find((t) => rest.startsWith(t + ' '));
  if (!type) return null;
  const parts = rest.slice(type.length + 1).split(' ');
  if (parts.length < 2) return null;
  const schema = parts[0];
  const name = parts.length > 2 ? parts.slice(1, -1).join(' ') : parts[1];
  return { id: Number(m[1]), type, schema, name, line };
}

/** Split `pg_restore -f -` output into {dumpId → sql} using its "-- TOC entry N" markers. */
export function splitTocSql(sql) {
  const out = new Map(); let cur = null, buf = [];
  for (const l of sql.split('\n')) {
    const m = /^-- TOC entry (\d+)/.exec(l);
    if (m) { if (cur !== null) out.set(cur, buf.join('\n')); cur = Number(m[1]); buf = []; continue; }
    if (cur !== null) buf.push(l);
  }
  if (cur !== null) out.set(cur, buf.join('\n'));
  return out;
}

const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const refRe = (schema, name) => new RegExp(reEsc(qi(schema) + '.' + qi(name)) + '(?![\\w"])');

/**
 * Pick the TOC entries that make up `tables` (["schema.table"]): the table, its data, and every index, constraint,
 * trigger, default and owned sequence whose SQL names it. `entrySql` maps dumpId → SQL (for the dependent types).
 */
export function selectTocEntries(toc, tables, entrySql) {
  const targets = tables.map((t) => { const i = t.indexOf('.'); return i > 0 ? { schema: t.slice(0, i), name: t.slice(i + 1) } : { schema: 'public', name: t }; });
  const keep = new Set(); const found = new Set(); const seqs = new Set();
  for (const e of toc) {
    for (const t of targets) {
      if ((e.type === 'TABLE' || e.type === 'TABLE DATA') && e.schema === t.schema && e.name === t.name) { keep.add(e.id); found.add(`${t.schema}.${t.name}`); }
    }
  }
  for (const e of toc) {
    if (!['INDEX', 'CONSTRAINT', 'FK CONSTRAINT', 'TRIGGER', 'DEFAULT', 'SEQUENCE OWNED BY', 'SEQUENCE', 'COMMENT', 'POLICY', 'ROW SECURITY', 'RULE'].includes(e.type)) continue;
    const sql = entrySql.get(e.id) || '';
    if (targets.some((t) => refRe(t.schema, t.name).test(sql))) {
      keep.add(e.id);
      for (const m of sql.matchAll(/nextval\('([^']+)'/g)) seqs.add(m[1].replace(/"/g, ''));
      const own = /ALTER SEQUENCE ("(?:[^"]|"")+")\.("(?:[^"]|"")+") OWNED BY/.exec(sql);
      if (own) seqs.add(`${own[1].slice(1, -1)}.${own[2].slice(1, -1)}`);
      const ident = /SEQUENCE NAME ("(?:[^"]|"")+")\.("(?:[^"]|"")+")/.exec(sql);
      if (ident) seqs.add(`${ident[1].slice(1, -1)}.${ident[2].slice(1, -1)}`);
    }
  }
  for (const e of toc) {
    if ((e.type === 'SEQUENCE' || e.type === 'SEQUENCE SET' || e.type === 'SEQUENCE OWNED BY') && (seqs.has(`${e.schema}.${e.name}`) || seqs.has(e.name))) keep.add(e.id);
  }
  return { ids: keep, found: [...found], missing: tables.filter((t) => !found.has(t.includes('.') ? t : 'public.' + t)), sequences: [...seqs] };
}

/**
 * Rename tables (and their indexes, constraints and sequences) in plain pg_restore SQL so a copy can sit next to the
 * live objects. COPY data rows are left untouched.
 */
export function pgRenamer(tables, sequences, suffix) {
  const renames = [];
  for (const t of [...tables, ...sequences]) {
    const i = t.indexOf('.'); const schema = i > 0 ? t.slice(0, i) : 'public'; const name = i > 0 ? t.slice(i + 1) : t;
    renames.push([new RegExp(refRe(schema, name).source, 'g'), qi(schema) + '.' + qi(name + suffix)]);
    renames.push([new RegExp(`'${reEsc(qi(schema) + '.' + qi(name))}'`, 'g'), `'${qi(schema)}.${qi(name + suffix)}'`]);
  }
  let inCopy = false;
  return (l) => {
    if (inCopy) { if (l === '\\.') inCopy = false; return l; }
    let x = l;
    for (const [re, to] of renames) x = x.replace(re, to);
    x = x.replace(/(ADD CONSTRAINT |CREATE (?:UNIQUE )?INDEX |CREATE (?:CONSTRAINT )?TRIGGER )"((?:[^"]|"")+)"/g, (_, p, n) => `${p}"${n}${suffix}"`);
    if (/^COPY .* FROM stdin;$/.test(x)) inCopy = true;
    return x;
  };
}
export const renamePgSql = (sql, tables, sequences, suffix) => sql.split('\n').map(pgRenamer(tables, sequences, suffix)).join('\n');
export async function renamePgSqlFile(inFile, outFile, tables, sequences, suffix) {
  const fn = pgRenamer(tables, sequences, suffix); const w = writer(outFile);
  for await (const l of lines(inFile)) await w.line(fn(l));
  await w.end();
}

// ---------------------------------------------------------------- masking
const MASK_DIALECTS = {
  mysql: {
    id: (s) => s.split('.').map((p) => '`' + p.replace(/`/g, '``') + '`').join('.'),
    h: (c) => `SHA2(CAST(${c} AS CHAR), 256)`,
    cat: (...a) => `CONCAT(${a.join(', ')})`, left: (x, n) => `LEFT(${x}, ${n})`, upper: (x) => `UPPER(${x})`,
  },
  postgres: {
    id: (s) => s.split('.').map((p) => '"' + p.replace(/"/g, '""') + '"').join('.'),
    h: (c) => `encode(sha256(convert_to(CAST(${c} AS text), 'UTF8')), 'hex')`,
    cat: (...a) => a.join(' || '), left: (x, n) => `left(${x}, ${n})`, upper: (x) => `upper(${x})`,
  },
  sqlite: {
    id: (s) => '"' + s.replace(/"/g, '""') + '"',
    h: (c) => `vb_sha256(${c})`,
    cat: (...a) => a.join(' || '), left: (x, n) => `substr(${x}, 1, ${n})`, upper: (x) => `upper(${x})`,
  },
  mssql: {
    id: (s) => s.split('.').map((p) => '[' + p.replace(/]/g, ']]') + ']').join('.'),
    h: (c) => `LOWER(CONVERT(varchar(64), HASHBYTES('SHA2_256', CAST(${c} AS nvarchar(4000))), 2))`,
    cat: (...a) => `CONCAT(${a.join(', ')})`, left: (x, n) => `LEFT(${x}, ${n})`, upper: (x) => `UPPER(${x})`,
  },
};
const lit = (v) => "'" + String(v ?? '').replace(/'/g, "''") + "'";

/** One UPDATE statement that masks `rule.column` of `rule.table` in the given SQL dialect. */
export function maskSql(dialect, rule) {
  const d = MASK_DIALECTS[dialect];
  if (!d) throw new Error(`Masking is not supported for ${dialect}`);
  if (!rule?.table || !rule?.column) throw new Error('Mask rules need a table and a column');
  const c = d.id(rule.column);
  const expr = {
    email: () => d.cat(lit('user_'), d.left(d.h(c), 10), lit('@example.invalid')),
    name: () => d.cat(lit('Person '), d.upper(d.left(d.h(c), 6))),
    hash: () => d.h(c),
    redact: () => lit('REDACTED'),
    null: () => 'NULL',
    fixed: () => lit(rule.value),
  }[rule.method];
  if (!expr) throw new Error(`Unknown masking method ${rule.method}`);
  return `UPDATE ${d.id(rule.table)} SET ${c} = ${expr()} WHERE ${c} IS NOT NULL`;
}

/** MongoDB updateMany arguments for a mask rule (aggregation-pipeline update, MongoDB 4.2+; hash needs 7.0+). */
export function maskMongo(rule) {
  if (!rule?.table || !rule?.column) throw new Error('Mask rules need a collection and a field');
  const f = rule.column; const id = { $toString: '$_id' };
  const value = {
    email: { $concat: ['user_', id, '@example.invalid'] },
    name: { $concat: ['Person ', { $toUpper: { $substrCP: [id, { $max: [0, { $subtract: [{ $strLenCP: id }, 6] }] }, 6] } }] },
    hash: { $toString: { $toHashedIndexKey: '$' + f } },
    redact: 'REDACTED', null: null, fixed: rule.value ?? '',
  }[rule.method];
  if (value === undefined) throw new Error(`Unknown masking method ${rule.method}`);
  return { collection: rule.table, filter: { [f]: { $exists: true, $ne: null } }, update: [{ $set: { [f]: rule.method === 'null' || rule.method === 'redact' || rule.method === 'fixed' ? { $literal: value } : value } }] };
}

// ---------------------------------------------------------------- drill checks
const OPS = {
  '>': (a, b) => Number(a) > Number(b), '>=': (a, b) => Number(a) >= Number(b), '<': (a, b) => Number(a) < Number(b),
  '<=': (a, b) => Number(a) <= Number(b), '=': (a, b) => String(a) === String(b), '!=': (a, b) => String(a) !== String(b),
  contains: (a, b) => String(a ?? '').includes(String(b)), nonempty: (a) => a !== null && a !== undefined && String(a) !== '',
};
export const CHECK_OPS = Object.keys(OPS);
export function compare(actual, op, expected) {
  const fn = OPS[op];
  if (!fn) throw new Error(`Unknown comparison ${op}`);
  return fn(actual, expected);
}

/** Simple glob (*, ?) used for Redis key filters. */
export function globToRegex(glob) {
  return new RegExp('^' + String(glob).split('').map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : reEsc(ch))).join('') + '$', 's');
}
