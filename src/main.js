// Single entry point, used by the standalone executables (vaultbase, vaultbase.exe) and `node src/main.js`.
//   vaultbase [server]        web UI + API + worker + scheduler (default)
//   vaultbase agent           remote agent (needs VAULTBASE_URL and VAULTBASE_AGENT_TOKEN)
//   vaultbase cli <command>   maintenance commands (user:reset-password, key:generate, …)
//   vaultbase version
globalThis.__VB_MAIN__ = true;
// node:sqlite is still flagged experimental: keep its one-line warning out of service logs.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(`${w.name}: ${w.message}`); });

const HELP = `Vaultbase: database backups (full, incremental, differential, snapshot)

Usage:
  vaultbase [server]          start the web app, API, job worker and scheduler
  vaultbase agent             run a remote agent (VAULTBASE_URL, VAULTBASE_AGENT_TOKEN)
  vaultbase cli <command>     user:reset-password <email> [password] | user:disable-2fa <email>
                              user:make-super-admin <email> | key:generate | key:reencrypt
  vaultbase version

Configuration comes from environment variables, or a .env file in the working directory
(PORT, APP_URL, DATA_DIR, APP_KEY, METRICS_TOKEN, MAIL_*, OAUTH_*). See the README.`;

/** VAULTBASE_LOG_FILE: also append all output to a file (set by the Windows installer: tasks have no console). */
async function logToFile() {
  await import('./config.js'); // loads VAULTBASE_ENV_FILE / .env into process.env
  const file = process.env.VAULTBASE_LOG_FILE;
  if (!file) return;
  const fs = await import('node:fs');
  try { if (fs.statSync(file).size > 10 * 1048576) fs.renameSync(file, file + '.1'); } catch { /* new file */ }
  const out = fs.createWriteStream(file, { flags: 'a' });
  for (const s of [process.stdout, process.stderr]) {
    const write = s.write.bind(s);
    s.write = (chunk, ...rest) => { out.write(chunk); return write(chunk, ...rest); };
  }
}

const cmd = process.argv[2] || 'server';
const fail = (e) => { console.error(e?.stack || e); process.exit(1); };
switch (cmd) {
  case 'server': logToFile().then(() => import('./server.js')).then((m) => m.startServer()).catch(fail); break;
  case 'agent': logToFile().then(() => import('./agent.js')).catch(fail); break;
  case 'cli': process.argv.splice(2, 1); import('./cli.js').catch(fail); break;
  case 'version': case '--version': case '-v': import('./config.js').then((m) => console.log(m.config.version)).catch(fail); break;
  case 'help': case '--help': case '-h': console.log(HELP); break;
  default: console.error(`Unknown command "${cmd}"\n\n${HELP}`); process.exit(2);
}
