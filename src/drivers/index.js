import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { ulid } from '../crypto.js';
import { openTunnel, sshConnect } from '../ssh.js';
import mysql from './mysql.js';
import postgres from './postgres.js';
import mssql from './mssql.js';
import mongodb from './mongodb.js';
import sqlite from './sqlite.js';
import firebird from './firebird.js';
import redis from './redis.js';

export const DRIVERS = Object.assign(Object.create(null), { mysql, mariadb: mysql, postgres, mssql, mongodb, sqlite, firebird, redis, valkey: redis });
for (const d of new Set(Object.values(DRIVERS))) if (d.native) d.native.parent = d;

export function driverFor(type) {
  const d = DRIVERS[type];
  if (!d) throw new Error(`Unsupported database type ${type}`);
  return d;
}

/** Build a plain connection object from a server row (+ decrypted secret). */
export function connOf(server) {
  return {
    type: server.type, host: server.host, port: server.port, username: server.username,
    password: server.secret?.password || '', uri: server.secret?.uri || '', options: server.options || {},
  };
}

/** Make a per-operation context: temp dir, logging, cancellation. */
export function makeCtx({ log = () => {}, signal } = {}) {
  const dir = path.join(config.tmpDir, 'op-' + ulid());
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  return {
    log, signal, dir,
    tmp: (name) => path.join(dir, `${n++}-${name}`),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Run fn(conn) with an SSH tunnel opened when the server has an SSH config. */
export async function withConnection(server, ssh, ctx, fn) {
  const conn = connOf(server);
  let tunnel = null, client = null;
  try {
    if (ssh) {
      if (server.type === 'sqlite') { client = await sshConnect(ssh); conn.sshClient = client; ctx.log('info', `SSH session open to ${ssh.host}`); }
      else if (conn.uri) ctx.log('warn', 'SSH tunnel ignored: a connection URI is set');
      else {
        tunnel = await openTunnel(ssh, conn.host, conn.port, ctx.log);
        conn.host = tunnel.host; conn.port = tunnel.port;
      }
    }
    return await fn(conn);
  } finally {
    tunnel?.close(); try { client?.end(); } catch { /* */ }
  }
}
