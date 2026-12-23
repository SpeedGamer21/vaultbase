// Unit tests for the restore-time transforms, forecast and throttling (no database needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  cutBinlogSql, binlogHeaderTime, filterMysqlDump, parseTocLine, splitTocSql, selectTocEntries, renamePgSql,
  maskSql, maskMongo, compare, globToRegex,
} from '../src/backup/filters.js';
import { linearForecast, reconstructSeries } from '../src/forecast.js';
import { stopsInside, restorableElsewhere } from '../src/jobs/pitr-rules.js';
import { Throttle, rateOf } from '../src/storage/throttle.js';
import { normalizeIncludedTables, includedTables, MAX_INCLUDED_TABLES } from '../src/drivers/common.js';
import { pgTablePattern } from '../src/drivers/postgres.js';
import mssql, { mssqlTableName } from '../src/drivers/mssql.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-feat-'));
const tmp = (name, body) => { const f = path.join(dir, name); if (body !== undefined) fs.writeFileSync(f, body); return f; };

test('binlog header times are parsed as UTC', () => {
  assert.equal(binlogHeaderTime('#251222 12:03:41 server id 1  end_log_pos 318 CRC32 0x1'), Date.UTC(2025, 11, 22, 12, 3, 41));
  assert.equal(binlogHeaderTime('#251222  9:00:00 server id 1  end_log_pos 4'), Date.UTC(2025, 11, 22, 9, 0, 0));
  assert.equal(binlogHeaderTime('# at 4'), null);
});

test('binlog slice is cut before the first event at the stop time', async () => {
  const sql = [
    '/*!50530 SET @@SESSION.PSEUDO_SLAVE_MODE=1*/;', 'DELIMITER /*!*/;',
    '# at 4', '#251222 12:00:00 server id 1  end_log_pos 126  Start: binlog v 4', "BINLOG 'AAA='/*!*/;",
    '# at 157', '#251222 12:01:00 server id 1  end_log_pos 236  Query', 'SET TIMESTAMP=1766404860/*!*/;', 'BEGIN', '/*!*/;',
    '# at 236', '#251222 12:01:00 server id 1  end_log_pos 300  Query', "INSERT INTO t VALUES (1)", '/*!*/;',
    '# at 300', '#251222 12:01:00 server id 1  end_log_pos 330  Xid = 9', 'COMMIT/*!*/;',
    '# at 330', '#251222 12:05:00 server id 1  end_log_pos 400  Query', 'BEGIN', '/*!*/;',
    '# at 400', '#251222 12:05:00 server id 1  end_log_pos 460  Query', "INSERT INTO t VALUES (2)", '/*!*/;',
    'DELIMITER ;', '# End of log file',
  ].join('\n');
  const out = tmp('cut.sql');
  const r = await cutBinlogSql(tmp('slice.sql', sql), out, Date.UTC(2025, 11, 22, 12, 3, 0));
  const got = fs.readFileSync(out, 'utf8');
  assert.equal(r.stopped, true);
  assert.equal(r.kept, 4);
  assert.match(got, /VALUES \(1\)/);
  assert.doesNotMatch(got, /VALUES \(2\)/);
  assert.match(got, /ROLLBACK .*\/\*!\*\/;\nDELIMITER ;\n$/);
  const all = await cutBinlogSql(tmp('slice2.sql', sql), tmp('cut2.sql'), Date.UTC(2026, 0, 1));
  assert.equal(all.stopped, false);
});

const DUMP = [
  '-- MySQL dump 10.13', '/*!40101 SET NAMES utf8mb4 */;',
  '--', '-- Table structure for table `customers`', '--', 'DROP TABLE IF EXISTS `customers`;', 'CREATE TABLE `customers` (', '  `id` int NOT NULL,', '  PRIMARY KEY (`id`)', ') ENGINE=InnoDB;',
  '--', '-- Dumping data for table `customers`', '--', 'LOCK TABLES `customers` WRITE;', "INSERT INTO `customers` VALUES (1,'`customers` in a string');", 'UNLOCK TABLES;',
  '--', '-- Table structure for table `orders`', '--', 'DROP TABLE IF EXISTS `orders`;', 'CREATE TABLE `orders` (', '  `id` int NOT NULL,', '  `customer_id` int,',
  '  CONSTRAINT `fk_cust` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)', ') ENGINE=InnoDB;',
  '--', '-- Dumping data for table `orders`', '--', 'LOCK TABLES `orders` WRITE;', '/*!40000 ALTER TABLE `orders` DISABLE KEYS */;', 'INSERT INTO `orders` VALUES (1,1);', 'UNLOCK TABLES;',
  'DELIMITER ;;', '/*!50003 CREATE*/ /*!50003 TRIGGER `orders_bi` BEFORE INSERT ON `orders` FOR EACH ROW SET NEW.id = NEW.id */;;', 'DELIMITER ;',
  '--', "-- Dumping routines for database 'shop'", '--', 'CREATE PROCEDURE p() SELECT 1;',
  '/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;', '-- Dump completed',
].join('\n');

test('mysqldump filter keeps only the selected tables', async () => {
  const out = tmp('f1.sql');
  const r = await filterMysqlDump(tmp('dump.sql', DUMP), out, ['orders', 'nope']);
  const got = fs.readFileSync(out, 'utf8');
  assert.deepEqual(r.found, ['orders']); assert.deepEqual(r.missing, ['nope']);
  assert.match(got, /CREATE TABLE `orders`/); assert.doesNotMatch(got, /CREATE TABLE `customers`/);
  assert.doesNotMatch(got, /PROCEDURE/); assert.match(got, /TRIGGER `orders_bi`/);
  assert.match(got, /^-- MySQL dump/); assert.match(got, /TIME_ZONE=@OLD_TIME_ZONE/);
});

test('mysqldump filter renames tables and constraints side by side', async () => {
  const out = tmp('f2.sql');
  await filterMysqlDump(tmp('dump2.sql', DUMP), out, ['orders', 'customers'], '_restored');
  const got = fs.readFileSync(out, 'utf8');
  assert.match(got, /CREATE TABLE `orders_restored`/);
  assert.match(got, /INSERT INTO `orders_restored` VALUES/);
  assert.match(got, /ALTER TABLE `orders_restored` DISABLE KEYS/);
  assert.match(got, /CONSTRAINT `fk_cust_restored` FOREIGN KEY/);
  assert.match(got, /REFERENCES `customers`/, 'references to other tables are not rewritten');
  assert.match(got, /'`customers` in a string'/, 'data values are untouched');
  assert.doesNotMatch(got, /TRIGGER/, 'triggers are dropped for renamed copies');
});

test('pg TOC parsing and table entry selection', () => {
  const toc = [
    ';', '; Archive created at ...',
    '215; 1259 16385 TABLE public orders postgres',
    '216; 1259 16390 SEQUENCE public orders_id_seq postgres',
    '3300; 0 0 SEQUENCE OWNED BY public orders_id_seq postgres',
    '3301; 2604 16391 DEFAULT public orders id postgres',
    '217; 1259 16400 TABLE public customers postgres',
    '3302; 0 16385 TABLE DATA public orders postgres',
    '3303; 0 16400 TABLE DATA public customers postgres',
    '3304; 0 0 SEQUENCE SET public orders_id_seq postgres',
    '3305; 2606 16395 CONSTRAINT public orders orders_pkey postgres',
    '3306; 1259 16397 INDEX public orders_created_idx postgres',
    '3307; 1259 16398 INDEX public customers_email_idx postgres',
    '3308; 2606 16399 FK CONSTRAINT public orders orders_customer_fk postgres',
  ].map(parseTocLine).filter(Boolean);
  assert.equal(toc.length, 12);
  assert.deepEqual(toc.find((e) => e.id === 3305), { id: 3305, type: 'CONSTRAINT', schema: 'public', name: 'orders orders_pkey', line: toc.find((e) => e.id === 3305).line });
  const sql = splitTocSql([
    '-- TOC entry 216 (class 1259 OID 16390)', 'CREATE SEQUENCE "public"."orders_id_seq";',
    '-- TOC entry 3300 (class 0 OID 0)', 'ALTER SEQUENCE "public"."orders_id_seq" OWNED BY "public"."orders"."id";',
    '-- TOC entry 3301 (class 2604 OID 16391)', 'ALTER TABLE ONLY "public"."orders" ALTER COLUMN "id" SET DEFAULT "nextval"(\'"public"."orders_id_seq"\'::"regclass");',
    '-- TOC entry 3305 (class 2606 OID 16395)', 'ALTER TABLE ONLY "public"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id");',
    '-- TOC entry 3306 (class 1259 OID 16397)', 'CREATE INDEX "orders_created_idx" ON "public"."orders" USING "btree" ("created");',
    '-- TOC entry 3307 (class 1259 OID 16398)', 'CREATE INDEX "customers_email_idx" ON "public"."customers" USING "btree" ("email");',
    '-- TOC entry 3308 (class 2606 OID 16399)', 'ALTER TABLE ONLY "public"."orders" ADD CONSTRAINT "orders_customer_fk" FOREIGN KEY ("cid") REFERENCES "public"."customers"("id");',
  ].join('\n'));
  const sel = selectTocEntries(toc, ['public.orders'], sql);
  assert.deepEqual([...sel.ids].sort((a, b) => a - b), [215, 216, 3300, 3301, 3302, 3304, 3305, 3306, 3308]);
  assert.deepEqual(sel.found, ['public.orders']);
  assert.ok(sel.sequences.includes('public.orders_id_seq'));
  assert.equal(selectTocEntries(toc, ['customers'], sql).ids.has(3307), true, 'unqualified names default to public');
  assert.deepEqual(selectTocEntries(toc, ['public.missing'], sql).missing, ['public.missing']);
});

test('pg SQL rename keeps COPY data and renames dependent objects', () => {
  const sql = [
    'CREATE TABLE "public"."orders" ("id" integer DEFAULT "nextval"(\'"public"."orders_id_seq"\'::"regclass"));',
    'CREATE SEQUENCE "public"."orders_id_seq";',
    'COPY "public"."orders" ("id") FROM stdin;', '1\t"public"."orders"', '\\.',
    'ALTER TABLE ONLY "public"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id");',
    'CREATE UNIQUE INDEX "orders_idx" ON "public"."orders" USING "btree" ("id");',
    'ALTER TABLE ONLY "public"."orders_archive" ADD CONSTRAINT "x" CHECK (true);',
  ].join('\n');
  const out = renamePgSql(sql, ['public.orders'], ['public.orders_id_seq'], '_r').split('\n');
  assert.equal(out[0], 'CREATE TABLE "public"."orders_r" ("id" integer DEFAULT "nextval"(\'"public"."orders_id_seq_r"\'::"regclass"));');
  assert.equal(out[1], 'CREATE SEQUENCE "public"."orders_id_seq_r";');
  assert.equal(out[2], 'COPY "public"."orders_r" ("id") FROM stdin;');
  assert.equal(out[3], '1\t"public"."orders"', 'COPY rows untouched');
  assert.match(out[5], /"public"\."orders_r" ADD CONSTRAINT "orders_pkey_r"/);
  assert.match(out[6], /CREATE UNIQUE INDEX "orders_idx_r" ON "public"\."orders_r"/);
  assert.match(out[7], /"public"\."orders_archive"/, 'tables that only share a prefix are untouched');
});

test('masking SQL per dialect', () => {
  assert.equal(maskSql('mysql', { table: 'users', column: 'email', method: 'email' }),
    "UPDATE `users` SET `email` = CONCAT('user_', LEFT(SHA2(CAST(`email` AS CHAR), 256), 10), '@example.invalid') WHERE `email` IS NOT NULL");
  assert.equal(maskSql('postgres', { table: 'public.users', column: 'name', method: 'null' }), 'UPDATE "public"."users" SET "name" = NULL WHERE "name" IS NOT NULL');
  assert.equal(maskSql('sqlite', { table: 'users', column: 'ssn', method: 'hash' }), 'UPDATE "users" SET "ssn" = vb_sha256("ssn") WHERE "ssn" IS NOT NULL');
  assert.match(maskSql('mssql', { table: 'dbo.users', column: 'phone', method: 'fixed', value: "0'0" }), /^UPDATE \[dbo\]\.\[users\] SET \[phone\] = '0''0'/);
  assert.throws(() => maskSql('mysql', { table: 'u', column: 'c', method: 'shuffle' }), /Unknown masking method/);
  const m = maskMongo({ table: 'users', column: 'profile.email', method: 'email' });
  assert.equal(m.collection, 'users');
  assert.deepEqual(m.filter, { 'profile.email': { $exists: true, $ne: null } });
  assert.deepEqual(maskMongo({ table: 'u', column: 'x', method: 'null' }).update, [{ $set: { x: { $literal: null } } }]);
});

test('check comparisons and globs', () => {
  assert.equal(compare('12', '>', 10), true);
  assert.equal(compare(0, '>=', 1), false);
  assert.equal(compare('abc', 'contains', 'b'), true);
  assert.equal(compare(null, 'nonempty'), false);
  assert.throws(() => compare(1, '~', 1));
  assert.equal(globToRegex('session:*').test('session:42'), true);
  assert.equal(globToRegex('session:*').test('cart:1'), false);
  assert.equal(globToRegex('a?c.d').test('abc.d'), true);
});

test('linear forecast and days until full', () => {
  const s = Array.from({ length: 10 }, (_, i) => ({ day: `2026-01-${String(i + 1).padStart(2, '0')}`, bytes: 1000 + i * 100 }));
  const f = linearForecast(s);
  assert.ok(Math.abs(f.slope_per_day - 100) < 1e-6);
  assert.equal(f.projection.length, 30);
  assert.equal(f.projection[0].day, '2026-01-11');
  assert.equal(f.projection[0].bytes, 2000);
  assert.equal(f.days_to(2900), 10);
  assert.equal(f.days_to(100), 0);
  assert.equal(linearForecast([{ day: '2026-01-01', bytes: 5 }]), null);
  assert.equal(linearForecast([{ day: '2026-01-01', bytes: 5 }, { day: '2026-01-02', bytes: 5 }]).days_to(10), null, 'flat usage never fills');
  const r = reconstructSeries([{ created_at: '2026-01-01T10:00:00Z', size: 10 }, { created_at: '2026-01-03T10:00:00Z', size: 5 }], 3, Date.parse('2026-01-03T12:00:00Z'));
  assert.deepEqual(r, [{ day: '2026-01-01', bytes: 10 }, { day: '2026-01-02', bytes: 10 }, { day: '2026-01-03', bytes: 15 }]);
});

test('upload throttle holds the rate and keeps bytes intact', async () => {
  assert.equal(rateOf({ bandwidth_limit_mbps: 8 }), 1000000);
  assert.equal(rateOf({}), 0);
  const data = Buffer.alloc(300 * 1024, 7);
  const chunks = [];
  const t0 = Date.now();
  await pipeline(Readable.from([data]), new Throttle(1024 * 1024), new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } }));
  const ms = Date.now() - t0;
  assert.deepEqual(Buffer.concat(chunks), data);
  assert.ok(ms >= 250, `300 KiB at 1 MiB/s should take ~290 ms, took ${ms}`);
});

test('postgres masking hashes any text, backslashes included', () => {
  const sql = maskSql('postgres', { table: 'public.users', column: 'email', method: 'hash' });
  assert.match(sql, /convert_to\(CAST\("email" AS text\), 'UTF8'\)/);
  assert.doesNotMatch(sql, /::bytea/, 'text::bytea parses backslash escapes and fails on values like a\\b');
});

test('point-in-time restores only stop inside artifacts that support it', () => {
  assert.equal(stopsInside({ backup_type: 'incremental', meta: { format: 'mssql-native', kind: 'log' } }), true);
  assert.equal(stopsInside({ backup_type: 'differential', meta: { format: 'mssql-native', kind: 'differential' } }), false);
  assert.equal(stopsInside({ backup_type: 'differential', meta: { format: 'mysql-binlog' } }), true);
  assert.equal(stopsInside({ backup_type: 'incremental', meta: { format: 'mongo-oplog' } }), true);
  assert.equal(stopsInside({ backup_type: 'full', meta: {} }), false);
});

test('drills only pick restore points that restore under another name', () => {
  assert.equal(restorableElsewhere({ method: 'native', backup_type: 'incremental', meta: {} }, true), false, 'binlog/oplog slices name the source database');
  assert.equal(restorableElsewhere({ method: 'native', backup_type: 'full', meta: {} }, true), true);
  assert.equal(restorableElsewhere({ method: 'native', backup_type: 'incremental', meta: { format: 'mssql-native', kind: 'log' } }, false), true, 'SQL Server moves files on restore');
  assert.equal(restorableElsewhere({ method: 'delta', backup_type: 'incremental', meta: {} }, true), true);
  assert.equal(restorableElsewhere({ method: 'snapshot', backup_type: 'snapshot', meta: { format: 'pg-physical' } }, false), false);
});

test('plan table selection is normalized and validated', () => {
  assert.equal(normalizeIncludedTables(undefined, ['app']), null);
  assert.equal(normalizeIncludedTables({ app: [] }, ['app']), null, 'an empty list means the whole database');
  assert.deepEqual(normalizeIncludedTables({ app: [' orders ', 'orders', 'public.items'], gone: ['x'] }, ['app']), { app: ['orders', 'public.items'] },
    'trimmed, deduplicated, databases outside the plan dropped');
  assert.throws(() => normalizeIncludedTables(['orders'], ['app']), /must be an object/);
  assert.throws(() => normalizeIncludedTables({ app: 'orders' }, ['app']), /list of table names/);
  assert.throws(() => normalizeIncludedTables({ app: ['ok', ''] }, ['app']), /invalid table name/);
  assert.throws(() => normalizeIncludedTables({ app: ['a\nb'] }, ['app']), /invalid table name/);
  assert.throws(() => normalizeIncludedTables({ app: Array.from({ length: MAX_INCLUDED_TABLES + 1 }, (_, i) => 't' + i) }, ['app']), /Too many tables/);
  assert.throws(() => normalizeIncludedTables({ app: Array.from({ length: 200 }, (_, i) => 'x'.repeat(150) + i) }, ['app']), /Too many tables/, 'command line length is capped too');
  assert.deepEqual(includedTables({ include_tables: { app: ['orders'] } }, 'app'), ['orders']);
  assert.equal(includedTables({ include_tables: { app: ['orders'] } }, 'other'), null);
  assert.equal(includedTables({}, 'app'), null);
});

test('PostgreSQL table names become literal pg_dump patterns', () => {
  assert.equal(pgTablePattern('public.orders'), '"public"."orders"');
  assert.equal(pgTablePattern('orders'), '"orders"');
  assert.equal(pgTablePattern('sales.Order*Items'), '"sales"."Order*Items"', 'pattern characters are quoted');
  assert.equal(pgTablePattern('s.we"ird.name'), '"s"."we""ird.name"', 'quotes doubled, split at the first dot');
});

test('SQL Server extracts data of every table, or only the chosen ones', async () => {
  assert.equal(mssqlTableName('dbo.orders'), '[dbo].[orders]');
  assert.equal(mssqlTableName('orders'), '[dbo].[orders]', 'unqualified names are in dbo');
  assert.equal(mssqlTableName('sales.order lines'), '[sales].[order lines]');
  assert.equal(mssqlTableName('sales.we]ird.x'), '[sales].[we]]ird.x]', 'closing brackets doubled, split at the first dot');
  const conn = { host: 'db', port: 1433, username: 'sa', password: 'pw', options: {} };
  const all = await mssql.preview(conn, 'app', {});
  assert.match(all, /\/p:ExtractAllTableData=true/);
  assert.doesNotMatch(all, /TableData=\[/);
  const some = await mssql.preview(conn, 'app', { include_tables: { app: ['dbo.items', 'sales.order lines'], other: ['dbo.x'] } });
  assert.match(some, /\/p:ExtractAllTableData=false/);
  assert.doesNotMatch(some, /ExtractAllTableData=true/);
  assert.match(some, /\/p:TableData=\[dbo\]\.\[items\]/);
  assert.match(some, /"\/p:TableData=\[sales\]\.\[order lines\]"/, 'quoted in the preview because of the space');
  assert.doesNotMatch(some, /\[x\]/, 'other databases of the plan are not mixed in');
  assert.doesNotMatch(some, /pw/, 'password masked');
  assert.match(await mssql.preview(conn, 'other', { include_tables: { app: ['dbo.items'] } }), /ExtractAllTableData=true/, 'a database without a choice is backed up whole');
});

test('a partial SQL Server backup refuses to drop the target database', async () => {
  const ctx = { log() {}, tmp: () => path.join(dir, 'never') };
  await assert.rejects(mssql.restore({}, 'app', 'x.dacpac', ctx, { drop: true }, { tables: ['dbo.items'] }), /must not drop/);
});
