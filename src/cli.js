// Usage:
//   node src/cli.js user:reset-password <email> [newPassword]
//   node src/cli.js user:disable-2fa <email>
//   node src/cli.js user:make-super-admin <email>
//   node src/cli.js key:generate
//   node src/cli.js key:reencrypt          (after moving the old key to APP_PREVIOUS_KEYS)
import crypto from 'node:crypto';
import { repo, q, db } from './db.js';
import { hashPassword, seal, unseal, randomToken } from './crypto.js';

const [cmd, ...args] = process.argv.slice(2);
const user = (email) => {
  if (!email) { console.error('Give the email of the user'); process.exit(1); }
  const u = repo.find('users', { email }); if (!u) { console.error('No user with email ' + email); process.exit(1); } return u; };

switch (cmd) {
  case 'user:reset-password': {
    const u = user(args[0]); const pw = args[1] || randomToken(12);
    repo.update('users', u.id, { password_hash: hashPassword(pw) });
    q.run('DELETE FROM sessions WHERE user_id = ?', u.id);
    console.log(`Password for ${u.email} reset to: ${pw}`);
    break;
  }
  case 'user:disable-2fa': { const u = user(args[0]); repo.update('users', u.id, { totp_enabled: false, totp_secret: null, recovery_codes: null }); console.log('2FA disabled for ' + u.email); break; }
  case 'user:make-super-admin': { const u = user(args[0]); repo.update('users', u.id, { is_super_admin: true }); console.log(u.email + ' is now a super admin'); break; }
  case 'key:generate': console.log('base64:' + crypto.randomBytes(32).toString('base64')); break;
  case 'key:reencrypt': {
    let n = 0;
    for (const [table, cols] of Object.entries({ users: ['totp_secret'], ssh_configs: ['secret'], volumes: ['secret'], servers: ['secret'], notification_channels: ['secret'] })) {
      for (const row of db.prepare(`SELECT id, ${cols.join(',')} FROM ${table}`).all()) {
        for (const c of cols) if (row[c]) { db.prepare(`UPDATE ${table} SET ${c} = ? WHERE id = ?`).run(seal(unseal(row[c])), row.id); n++; }
      }
    }
    console.log(`Re-encrypted ${n} secret(s) with the current APP_KEY`);
    break;
  }
  default:
    console.log('Commands: user:reset-password <email> [password] | user:disable-2fa <email> | user:make-super-admin <email> | key:generate | key:reencrypt');
}
