import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const isWin = process.platform === 'win32';
const cache = new Map();

/** Resolve a CLI tool: VB_BIN_<NAME> env override, then PATH. Returns null when not found. */
export function which(name) {
  const envKey = 'VB_BIN_' + name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  if (process.env[envKey]) return process.env[envKey];
  if (cache.has(name)) return cache.get(name);
  const exts = isWin ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  let found = null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try { if (fs.statSync(p).isFile()) { found = p; break; } } catch { /* next */ }
    }
    if (found) break;
  }
  // Only cache hits: a tool installed while the server runs must be found without a restart.
  if (found) cache.set(name, found);
  return found;
}

export function requireTool(...names) {
  for (const n of names) { const p = which(n); if (p) return p; }
  throw new Error(`Required tool not found: ${names.join(' or ')}. Install it or set VB_BIN_${names[0].toUpperCase().replace(/[^A-Z0-9]/g, '_')}.`);
}

const SECRET_FLAG = /^(--password|-p|--pass|-password|\/SourcePassword|\/TargetPassword|\/SP|\/TP|-a)$/i;

/** Human-readable command line with secrets masked. */
export function formatCommand(cmd, args, mask = []) {
  const out = [path.basename(cmd)];
  for (let i = 0; i < args.length; i++) {
    let a = String(args[i]);
    for (const m of mask) if (m && a.includes(m)) a = a.split(m).join('****');
    if (i > 0 && SECRET_FLAG.test(String(args[i - 1]))) a = '****';
    out.push(/[\s"'$]/.test(a) ? JSON.stringify(a) : a);
  }
  return out.join(' ');
}

/**
 * Run a process.
 * opts: env, cwd, input (string|Buffer|Readable|file path via inputFile), stdout (Writable, not ended),
 *       signal (AbortSignal), log (fn(level,msg)), mask (secrets to hide), capture (default true unless stdout given),
 *       okCodes (array)
 */
export function run(cmd, args, opts = {}) {
  const { log, mask = [], signal } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    log?.('debug', '$ ' + formatCommand(cmd, args, mask));
    const child = spawn(cmd, args, {
      env: { ...process.env, ...(opts.env || {}) }, cwd: opts.cwd, windowsHide: true,
      stdio: [opts.input !== undefined || opts.inputFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const onAbort = () => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); };
    signal?.addEventListener('abort', onAbort, { once: true });

    let stdout = [], stderr = '', outLen = 0;
    const capture = opts.capture ?? !opts.stdout;
    if (opts.stdout) {
      child.stdout.on('data', (d) => { if (!opts.stdout.write(d)) { child.stdout.pause(); opts.stdout.once('drain', () => child.stdout.resume()); } });
    } else if (capture) child.stdout.on('data', (d) => { if (outLen < 64 * 1024 * 1024) { stdout.push(d); outLen += d.length; } });
    else child.stdout.resume();

    let errBuf = '';
    child.stderr.on('data', (d) => {
      const s = d.toString();
      if (stderr.length < 256 * 1024) stderr += s;
      errBuf += s;
      let i;
      while ((i = errBuf.indexOf('\n')) >= 0) {
        let line = errBuf.slice(0, i).trimEnd(); errBuf = errBuf.slice(i + 1);
        for (const m of mask) if (m) line = line.split(m).join('****');
        if (line) log?.('info', line);
      }
    });

    if (opts.inputFile) fs.createReadStream(opts.inputFile).on('error', reject).pipe(child.stdin);
    else if (opts.input !== undefined) {
      if (typeof opts.input?.pipe === 'function') opts.input.pipe(child.stdin);
      else child.stdin.end(opts.input);
    }
    child.stdin?.on('error', () => { /* child closed early; exit code reports the problem */ });

    child.on('error', (e) => { signal?.removeEventListener('abort', onAbort); reject(e.code === 'ENOENT' ? new Error(`Tool not found: ${cmd}`) : e); });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (errBuf.trim()) log?.('info', errBuf.trim());
      if (signal?.aborted) return reject(new Error('Cancelled'));
      const res = { code, stdout: Buffer.concat(stdout).toString('utf8'), stdoutBuffer: Buffer.concat(stdout), stderr };
      if (code === 0 || (opts.okCodes || []).includes(code)) resolve(res);
      else {
        let msg = (stderr || res.stdout).trim().split('\n').slice(-5).join('\n');
        for (const m of mask) if (m) msg = msg.split(m).join('****');
        reject(Object.assign(new Error(`${path.basename(cmd)} exited with code ${code}${msg ? ': ' + msg : ''}`), { code, stderr }));
      }
    });
  });
}

/** Run a shell script (hooks). */
export function runShell(script, env, opts = {}) {
  const sh = isWin ? which('bash') || which('sh') : '/bin/sh';
  if (!sh) throw new Error('No POSIX shell available to run hook script');
  const body = script.startsWith('#!') ? script : '#!/bin/sh\n' + script;
  return run(sh, ['-c', body], { ...opts, env });
}
