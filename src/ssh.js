import net from 'node:net';
import crypto from 'node:crypto';
import ssh2 from 'ssh2';

const { Client, utils } = ssh2;

function connectOpts(ssh) {
  const o = {
    host: ssh.host, port: ssh.port || 22, username: ssh.username, readyTimeout: 20000, keepaliveInterval: 15000,
    compress: ssh.compression ? 'force' : false,
  };
  const s = ssh.secret || {};
  if (ssh.auth_type === 'key') { o.privateKey = s.private_key; if (s.passphrase) o.passphrase = s.passphrase; }
  else o.password = s.password;
  if (o.compress === false) delete o.compress;
  return o;
}

export function sshConnect(ssh) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.once('ready', () => resolve(c)).once('error', reject).connect(connectOpts(ssh));
  });
}

/** Opens a local TCP listener forwarding to remoteHost:remotePort through SSH. Returns {host, port, close}. */
export async function openTunnel(ssh, remoteHost, remotePort, log) {
  const client = await sshConnect(ssh);
  const server = net.createServer((sock) => {
    client.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (err, stream) => {
      if (err) { log?.('warn', 'SSH forward failed: ' + err.message); return sock.destroy(); }
      sock.pipe(stream).pipe(sock);
      sock.on('error', () => stream.destroy()); stream.on('error', () => sock.destroy());
    });
  });
  await new Promise((r, j) => server.listen(0, '127.0.0.1', r).once('error', j));
  const { port } = server.address();
  log?.('info', `SSH tunnel open: 127.0.0.1:${port} → ${ssh.host} → ${remoteHost}:${remotePort}`);
  return {
    host: '127.0.0.1', port, client,
    close: () => { try { server.close(); } catch { /* */ } try { client.end(); } catch { /* */ } },
  };
}

export async function testSsh(ssh) {
  const c = await sshConnect(ssh);
  const out = await new Promise((resolve, reject) => {
    c.exec('echo vaultbase-ok', (err, stream) => {
      if (err) return reject(err);
      let d = ''; stream.on('data', (x) => (d += x)).on('close', () => resolve(d.trim()));
    });
  }).catch((e) => e.message);
  c.end();
  return out;
}

/** SFTP helpers on an existing tunnel/session (used for SQLite-over-SSH). */
export function sftpOf(client) {
  return new Promise((r, j) => client.sftp((e, s) => (e ? j(e) : r(s))));
}

export function generateKeyPair(comment = 'vaultbase') {
  // ed25519 in OpenSSH format via ssh2 utils
  const kp = utils.generateKeyPairSync('ed25519', { comment });
  return { privateKey: kp.private, publicKey: kp.public };
}

export const fingerprint = (pub) => 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(pub.split(' ')[1] || '', 'base64')).digest('base64').replace(/=+$/, '');
