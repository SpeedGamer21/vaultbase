// Build the standalone executable for the platform this runs on: dist/vaultbase (Linux/macOS) or dist/vaultbase.exe.
//   node scripts/build-binary.mjs            (needs Node.js 25.5+ for --build-sea)
// The app is bundled into one CommonJS file with esbuild, the web UI is embedded as SEA assets, and Node's own
// binary becomes the runtime. Database client tools (mysqldump, pg_dump, …) are not included: install them separately.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 25 || (major === 25 && minor < 5)) throw new Error(`Building the executable needs Node.js 25.5+ (--build-sea); this is ${process.version}`);

// 1. bundle
const bundle = path.join(dist, 'vaultbase.cjs');
await build({
  entryPoints: [path.join(root, 'src/main.js')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  // ssh2's optional native speed-ups: it falls back to pure JS without them.
  external: ['cpu-features', '*.node'],
  logLevel: 'warning', legalComments: 'none',
  logOverride: { 'empty-import-meta': 'silent' }, // guarded: import.meta.url is only read outside the executable
});

// 2. embed the web UI
const pub = path.join(root, 'public');
const files = fs.readdirSync(pub, { recursive: true }).map((f) => f.split(path.sep).join('/')).filter((f) => fs.statSync(path.join(pub, f)).isFile()).sort();
const hash = crypto.createHash('sha256');
for (const f of files) hash.update(f).update(fs.readFileSync(path.join(pub, f)));
const manifest = path.join(dist, 'public-manifest.json');
fs.writeFileSync(manifest, JSON.stringify({ hash: hash.digest('hex').slice(0, 16), files }));
const assets = { 'public-manifest.json': manifest };
for (const f of files) assets['public/' + f] = path.join(pub, f);

// 3. build the single executable application
const out = path.join(dist, process.platform === 'win32' ? 'vaultbase.exe' : 'vaultbase');
const seaConfig = path.join(dist, 'sea-config.json');
fs.writeFileSync(seaConfig, JSON.stringify({
  main: bundle, output: out, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: true, assets,
}, null, 2));
execFileSync(process.execPath, ['--build-sea', seaConfig], { stdio: 'inherit', cwd: root });
for (const f of [bundle, manifest, seaConfig]) fs.rmSync(f);
console.log(`Built ${path.relative(root, out)} (${(fs.statSync(out).size / 1048576).toFixed(1)} MiB)`);
