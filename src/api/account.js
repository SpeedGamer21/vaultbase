import express from 'express';
import { config } from '../config.js';
import { repo, q, audit, tx, now } from '../db.js';
import {
  hashPassword, verifyPassword, randomToken, sha256, generateTotpSecret, verifyTotp,
} from '../crypto.js';
import {
  createSession, destroySession, requireAuth, can, superAdmin, userOrgs, roleByName, createApiToken, abilitiesFor,
} from '../auth.js';
import { enabledProviders } from '../oauth.js';
import { mailConfigured, sendMail } from '../notify.js';
import {
  ABILITIES, DB_TYPES, VOLUME_TYPES, NOTIFY_TYPES, NOTIFY_EVENTS, BACKUP_TYPES, STRATEGIES, COMPRESSIONS, SYSTEM_ROLES, MASK_METHODS, CHECK_KINDS } from '../schemas.js';
import { CHECK_OPS } from '../backup/filters.js';
import { COMPRESSION_LEVELS } from '../backup/artifact.js';
import { which } from '../proc.js';
import { docRouter, httpError, serializeUser, page, list, text } from './util.js';

const loginAttempts = new Map();
function throttle(key) {
  const e = loginAttempts.get(key) || { n: 0, until: 0 };
  if (e.until > Date.now()) throw httpError(429, 'Too many attempts, try again in a minute');
  return { fail() { e.n++; if (e.n >= 5) { e.until = Date.now() + 60000; e.n = 0; } loginAttempts.set(key, e); }, ok() { loginAttempts.delete(key); } };
}
const validPassword = (pw) => {
  if (typeof pw !== 'string' || pw.length < 8) throw httpError(422, 'Password must be at least 8 characters');
  if (pw.length > 1024) throw httpError(422, 'Password is too long');
};
const validEmail = (v) => {
  const e = typeof v === 'string' ? v.trim() : '';
  if (!e) throw httpError(422, 'Email is required');
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(e)) throw httpError(422, 'That is not a valid email address');
  return e;
};

function statePayload(req) {
  const setup = repo.count('users') === 0;
  const base = {
    setup_required: setup, version: config.version, oauth_providers: enabledProviders(), oauth_only: config.oauth.onlyMode,
    mail_configured: mailConfigured(), two_factor_pending: !!req.session?.pending_2fa,
  };
  if (!req.user) return base;
  return {
    ...base, user: serializeUser(req.user), org: req.org, orgs: userOrgs(req.user), abilities: req.abilities,
    role: req.org ? q.get('SELECT r.name FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.user_id = ? AND m.org_id = ?', req.user.id, req.org.id)?.name || (req.user.is_super_admin ? 'super admin' : null) : null,
  };
}

export function publicAuthRoutes() {
  const r = express.Router();
  r.get('/state', (req, res) => res.json(statePayload(req)));
  r.post('/setup', (req, res) => {
    if (repo.count('users') > 0) throw httpError(409, 'Already set up');
    const { name, password, org_name } = req.body;
    const email = validEmail(req.body.email);
    validPassword(password);
    const user = tx(() => {
      const org = repo.insert('organizations', { name: org_name || 'Default' });
      const u = repo.insert('users', { email, name: name || email, password_hash: hashPassword(password), is_super_admin: true });
      repo.insert('memberships', { user_id: u.id, org_id: org.id, role_id: roleByName('admin').id });
      return u;
    });
    createSession(req, res, user);
    res.status(201).json({ ok: true });
  });
  r.post('/login', (req, res) => {
    if (config.oauth.onlyMode) throw httpError(403, 'Password login is disabled (OAuth only mode)');
    const t = throttle(`${req.ip}|${String(req.body.email).toLowerCase()}`);
    const user = repo.find('users', { email: String(req.body.email || '') });
    if (!user || !verifyPassword(req.body.password, user.password_hash)) { t.fail(); throw httpError(401, 'Invalid email or password'); }
    t.ok();
    createSession(req, res, user, { pending2fa: !!user.totp_enabled });
    res.json({ two_factor_required: !!user.totp_enabled });
  });
  r.post('/2fa', (req, res) => {
    const s = req.session;
    if (!s?.pending_2fa) throw httpError(400, 'No pending two-factor challenge');
    const t = throttle('2fa|' + s.user_id);
    const user = repo.get('users', s.user_id);
    const code = String(req.body.code || '').trim();
    let ok = verifyTotp(user.totp_secret, code);
    if (!ok && code.length > 6) {
      const h = sha256(code.replace(/\s|-/g, '').toLowerCase());
      const codes = user.recovery_codes || [];
      if (codes.includes(h)) { ok = true; repo.update('users', user.id, { recovery_codes: codes.filter((c) => c !== h) }); }
    }
    if (!ok) { t.fail(); throw httpError(401, 'Invalid code'); }
    t.ok();
    q.run('DELETE FROM sessions WHERE id = ?', s.id);
    createSession(req, res, user, { orgId: s.org_id });
    res.json({ ok: true });
  });
  r.post('/logout', (req, res) => { destroySession(req, res); res.json({ ok: true }); });
  r.post('/forgot', async (req, res) => {
    if (config.oauth.onlyMode) return res.status(404).end();
    const user = repo.find('users', { email: String(req.body.email || '') });
    if (user && mailConfigured()) {
      const token = randomToken(32);
      repo.insert('password_resets', { user_id: user.id, token_hash: sha256(token), expires_at: new Date(Date.now() + 3600000).toISOString() });
      await sendMail(user.email, 'Reset your Vaultbase password', `Open this link within one hour to choose a new password:\n\n${config.appUrl}/#/reset?token=${token}\n\nIgnore this email if you did not ask for it.`).catch((e) => console.error('[mail]', e.message));
    }
    res.json({ ok: true, message: 'If the account exists and mail is configured, a reset link was sent.' });
  });
  r.post('/reset', (req, res) => {
    if (config.oauth.onlyMode) return res.status(404).end();
    validPassword(req.body.password);
    const pr = repo.find('password_resets', { token_hash: sha256(String(req.body.token || '')) });
    if (!pr || pr.expires_at < now()) throw httpError(400, 'Reset link is invalid or expired');
    repo.update('users', pr.user_id, { password_hash: hashPassword(req.body.password) });
    q.run('DELETE FROM password_resets WHERE user_id = ?', pr.user_id);
    q.run('DELETE FROM sessions WHERE user_id = ?', pr.user_id);
    res.json({ ok: true });
  });
  r.post('/switch-org', requireAuth, (req, res) => {
    const org = userOrgs(req.user).find((o) => o.id === req.body.org_id);
    if (!org) throw httpError(404, 'Organization not found');
    if (req.session) repo.update('sessions', req.session.id, { org_id: org.id });
    res.json({ ok: true });
  });
  return r;
}

export function accountRoutes(docs) {
  // ---------- meta ----------
  const m = docRouter('/api/v1', 'Meta', docs);
  m.get('/meta', { summary: 'Engine, volume and notification schemas, abilities, tool availability' }, (req, res) => {
    const tools = ['mysqldump', 'mariadb-dump', 'mysqlbinlog', 'pg_dump', 'pg_basebackup', 'pg_combinebackup', 'sqlcmd', 'sqlpackage', 'mongodump', 'mongorestore', 'mongosh', 'gbak', 'redis-cli', 'valkey-cli', 'xtrabackup', 'mariadb-backup', 'smbclient', 'tar'];
    res.json({
      db_types: DB_TYPES, volume_types: VOLUME_TYPES, notify_types: NOTIFY_TYPES, notify_events: NOTIFY_EVENTS, backup_types: BACKUP_TYPES,
      strategies: STRATEGIES, compressions: Object.keys(COMPRESSIONS), abilities: ABILITIES, system_roles: Object.keys(SYSTEM_ROLES), timezone: config.tz,
      mask_methods: MASK_METHODS, check_kinds: CHECK_KINDS, check_ops: CHECK_OPS, compression_levels: COMPRESSION_LEVELS,
      tools: Object.fromEntries(tools.map((t) => [t, !!which(t)])),
    });
  });

  // ---------- profile ----------
  const p = docRouter('/api/v1/profile', 'Profile', docs);
  p.get('/', { summary: 'Current user' }, (req, res) => res.json(serializeUser(req.user)));
  p.patch('/', { summary: 'Update name/email' }, (req, res) => {
    const patch = {};
    if (req.body.name) patch.name = text(req.body.name, 'Name', 200);
    if (req.body.email) req.body.email = validEmail(req.body.email);
    if (req.body.email && req.body.email.toLowerCase() !== req.user.email.toLowerCase()) {
      if (repo.find('users', { email: req.body.email })) throw httpError(409, 'Email already used');
      if (!verifyPassword(req.body.current_password, req.user.password_hash) && req.user.password_hash) throw httpError(403, 'Current password required to change email');
      patch.email = req.body.email;
    }
    res.json(serializeUser(repo.update('users', req.user.id, patch)));
  });
  p.post('/password', { summary: 'Change password' }, (req, res) => {
    if (req.user.password_hash && !verifyPassword(req.body.current_password, req.user.password_hash)) throw httpError(403, 'Current password is wrong');
    validPassword(req.body.password);
    repo.update('users', req.user.id, { password_hash: hashPassword(req.body.password) });
    q.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', req.user.id, req.session?.id || '');
    res.json({ ok: true });
  });
  p.post('/2fa/setup', { summary: 'Start TOTP enrolment' }, (req, res) => {
    const secret = generateTotpSecret();
    repo.update('users', req.user.id, { totp_secret: secret, totp_enabled: false });
    const label = encodeURIComponent(`Vaultbase:${req.user.email}`);
    res.json({ secret, otpauth_url: `otpauth://totp/${label}?secret=${secret}&issuer=Vaultbase&algorithm=SHA1&digits=6&period=30` });
  });
  p.post('/2fa/enable', { summary: 'Confirm TOTP enrolment, returns recovery codes once' }, (req, res) => {
    const u = repo.get('users', req.user.id);
    if (!u.totp_secret || !verifyTotp(u.totp_secret, req.body.code)) throw httpError(422, 'Invalid code');
    const codes = Array.from({ length: 8 }, () => randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 10));
    repo.update('users', u.id, { totp_enabled: true, recovery_codes: codes.map((c) => sha256(c)) });
    audit(req, 'user.2fa.enable', u.id);
    res.json({ recovery_codes: codes });
  });
  p.post('/2fa/disable', { summary: 'Disable two-factor authentication' }, (req, res) => {
    const u = repo.get('users', req.user.id);
    if (u.password_hash && !verifyPassword(req.body.password, u.password_hash)) throw httpError(403, 'Password is wrong');
    repo.update('users', u.id, { totp_enabled: false, totp_secret: null, recovery_codes: null });
    audit(req, 'user.2fa.disable', u.id);
    res.json({ ok: true });
  });
  p.get('/sessions', { summary: 'Active sessions' }, (req, res) => res.json(q.all('SELECT id, ip, user_agent, created_at, expires_at FROM sessions WHERE user_id = ? AND pending_2fa = 0 AND expires_at > ? ORDER BY created_at DESC', req.user.id, now()).map((s) => ({ ...s, current: s.id === req.session?.id }))));

  // ---------- API tokens ----------
  const t = docRouter('/api/v1/tokens', 'API tokens', docs);
  t.get('/', { summary: 'List my API tokens' }, (req, res) => res.json(q.all('SELECT id, name, org_id, last_used_at, expires_at, created_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC', req.user.id)));
  t.post('/', { summary: 'Create an API token (value returned once). Body {name, expires_days?}' }, (req, res) => {
    if (req.isApi) throw httpError(403, 'Tokens cannot mint tokens');
    const tok = createApiToken(req.user, req.org.id, text(req.body.name, 'Name', 200), Number(req.body.expires_days) || null);
    audit(req, 'token.create', tok.id);
    res.status(201).json({ id: tok.id, name: tok.name, token: tok.token, expires_at: tok.expires_at });
  });
  t.delete('/:id', { summary: 'Revoke an API token' }, (req, res) => { q.run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', req.params.id, req.user.id); res.status(204).end(); });

  // ---------- users (current organisation) ----------
  const u = docRouter('/api/v1/users', 'Users', docs);
  u.get('/', { summary: 'Members of the current organization' }, (req, res) => {
    res.json(q.all(`SELECT u.*, r.name role, r.id role_id, m.id membership_id FROM memberships m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id WHERE m.org_id = ? ORDER BY u.email`, req.org.id)
      .map((row) => ({ ...serializeUser({ ...row, is_super_admin: !!row.is_super_admin, totp_enabled: !!row.totp_enabled }), role: row.role, role_id: row.role_id })));
  });
  u.post('/', { summary: 'Add a user to the organization (creates the account if needed). Body {email, name, password?, role_id}', ability: 'manage-users' }, can('manage-users'), async (req, res) => {
    const { name, password, role_id } = req.body;
    const email = validEmail(req.body.email);
    const role = repo.get('roles', role_id) || roleByName('member');
    let user = repo.find('users', { email });
    let invited = false;
    if (!user) {
      if (password) validPassword(password);
      user = repo.insert('users', { email, name: name || email, password_hash: password ? hashPassword(password) : null });
      if (!password && mailConfigured()) {
        const token = randomToken(32);
        repo.insert('password_resets', { user_id: user.id, token_hash: sha256(token), expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
        await sendMail(email, `You were invited to Vaultbase (${req.org.name})`, `Choose your password here (valid 7 days):\n\n${config.appUrl}/#/reset?token=${token}`).catch(() => {});
        invited = true;
      }
    }
    if (repo.find('memberships', { user_id: user.id, org_id: req.org.id })) throw httpError(409, 'User already belongs to this organization');
    repo.insert('memberships', { user_id: user.id, org_id: req.org.id, role_id: role.id });
    if (req.body.is_super_admin && req.user.is_super_admin) repo.update('users', user.id, { is_super_admin: true });
    audit(req, 'user.add', user.id, { role: role.name });
    res.status(201).json({ ...serializeUser(repo.get('users', user.id)), invited });
  });
  u.patch('/:id', { summary: 'Change role / super admin flag / name', ability: 'manage-users' }, can('manage-users'), (req, res) => {
    const target = repo.get('users', req.params.id);
    const mem = target && repo.find('memberships', { user_id: target.id, org_id: req.org.id });
    if (!mem) throw httpError(404, 'Not found');
    if (target.is_super_admin && !req.user.is_super_admin) throw httpError(403, 'Only super admins can modify super admins');
    if (req.body.role_id) { if (!repo.get('roles', req.body.role_id)) throw httpError(422, 'Unknown role'); repo.update('memberships', mem.id, { role_id: req.body.role_id }); }
    if (req.body.is_super_admin !== undefined) {
      if (!req.user.is_super_admin) throw httpError(403, 'Only super admins can grant super admin');
      if (!req.body.is_super_admin && target.id === req.user.id) throw httpError(409, 'You cannot remove your own super admin flag');
      repo.update('users', target.id, { is_super_admin: !!req.body.is_super_admin });
    }
    if (req.body.name) repo.update('users', target.id, { name: req.body.name });
    if (req.body.password && req.user.is_super_admin) { validPassword(req.body.password); repo.update('users', target.id, { password_hash: hashPassword(req.body.password) }); }
    if (req.body.reset_2fa && req.user.is_super_admin) repo.update('users', target.id, { totp_enabled: false, totp_secret: null, recovery_codes: null });
    audit(req, 'user.update', target.id, { role_id: req.body.role_id, is_super_admin: req.body.is_super_admin });
    res.json(serializeUser(repo.get('users', target.id)));
  });
  u.delete('/:id', { summary: 'Remove from organization (or delete the account: ?delete_account=true)', ability: 'manage-users' }, can('manage-users'), (req, res) => {
    const target = repo.get('users', req.params.id);
    if (!target) throw httpError(404, 'Not found');
    if (target.id === req.user.id) throw httpError(409, 'You cannot delete yourself');
    if (target.is_super_admin && !req.user.is_super_admin) throw httpError(403, 'Only super admins can remove super admins');
    if (target.is_super_admin && repo.count('users', { is_super_admin: 1 }) <= 1) throw httpError(409, 'Cannot delete the last super admin');
    const orgs = q.all('SELECT org_id FROM memberships WHERE user_id = ?', target.id).map((r) => r.org_id);
    if (req.query.delete_account === 'true') {
      if (!req.user.is_super_admin && (orgs.length > 1 || orgs[0] !== req.org.id)) throw httpError(403, 'This user belongs to other organizations: only a super admin can delete the account');
      repo.del('users', target.id);
    } else q.run('DELETE FROM memberships WHERE user_id = ? AND org_id = ?', target.id, req.org.id);
    audit(req, 'user.remove', target.id);
    res.status(204).end();
  });

  // ---------- roles ----------
  const r = docRouter('/api/v1/roles', 'Roles', docs);
  r.get('/', { summary: 'List roles' }, (req, res) => res.json(repo.all('roles', {}, 'is_system DESC, name ASC').map((x) => ({ ...x, users: repo.count('memberships', { role_id: x.id }) }))));
  r.post('/', { summary: 'Create a custom role (super admin)' }, superAdmin, (req, res) => {
    if (!req.body.name) throw httpError(422, 'Name is required');
    const ab = list(req.body.abilities, 'abilities').filter((a) => ABILITIES.includes(a));
    res.status(201).json(repo.insert('roles', { name: req.body.name, abilities: ab, is_system: false }));
  });
  r.patch('/:id', { summary: 'Update a custom role (super admin)' }, superAdmin, (req, res) => {
    const role = repo.get('roles', req.params.id);
    if (!role) throw httpError(404, 'Not found');
    if (role.is_system) throw httpError(409, 'System roles cannot be modified');
    res.json(repo.update('roles', role.id, { name: req.body.name ?? role.name, abilities: (req.body.abilities === undefined ? role.abilities : list(req.body.abilities, 'abilities')).filter((a) => ABILITIES.includes(a)) }));
  });
  r.delete('/:id', { summary: 'Delete a custom role (only when unused)' }, superAdmin, (req, res) => {
    const role = repo.get('roles', req.params.id);
    if (!role) throw httpError(404, 'Not found');
    if (role.is_system) throw httpError(409, 'System roles cannot be deleted');
    if (repo.count('memberships', { role_id: role.id })) throw httpError(409, 'Role is still assigned to users');
    repo.del('roles', role.id); res.status(204).end();
  });

  // ---------- organizations (super admin) ----------
  const o = docRouter('/api/v1/organizations', 'Organizations', docs);
  o.get('/', { summary: 'List organizations (yours, or all for super admins)' }, (req, res) => res.json(userOrgs(req.user).map((x) => ({ ...x, members: repo.count('memberships', { org_id: x.id }), servers: repo.count('servers', { org_id: x.id }) }))));
  o.post('/', { summary: 'Create an organization (super admin)' }, superAdmin, (req, res) => {
    if (!req.body.name) throw httpError(422, 'Name is required');
    const org = repo.insert('organizations', { name: req.body.name });
    repo.insert('memberships', { user_id: req.user.id, org_id: org.id, role_id: roleByName('admin').id });
    res.status(201).json(org);
  });
  o.patch('/:id', { summary: 'Rename an organization (super admin)' }, superAdmin, (req, res) => res.json(repo.update('organizations', req.params.id, { name: req.body.name })));
  o.delete('/:id', { summary: 'Delete an organization and everything in it (super admin)' }, superAdmin, (req, res) => {
    if (repo.count('organizations') <= 1) throw httpError(409, 'Cannot delete the last organization');
    if (repo.count('snapshots', { org_id: req.params.id })) throw httpError(409, 'Organization still has backups: delete them first');
    repo.del('organizations', req.params.id); res.status(204).end();
  });

  // ---------- audit ----------
  const a = docRouter('/api/v1/audit', 'Audit log', docs);
  a.get('/', { summary: 'Audit log of the organization', ability: 'manage-users' }, can('manage-users'), (req, res) => {
    const pg = page(req, 100);
    res.json(q.all('SELECT a.*, u.email FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE a.org_id = ? ORDER BY a.id DESC LIMIT ? OFFSET ?', req.org.id, pg.limit, pg.offset));
  });

  return [m.router, p.router, t.router, u.router, r.router, o.router, a.router];
}
export { abilitiesFor };
