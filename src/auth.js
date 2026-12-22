import { config } from './config.js';
import { repo, q, now } from './db.js';
import { randomToken, sha256, ulid } from './crypto.js';
import { ABILITIES, SYSTEM_ROLES } from './schemas.js';

export const COOKIE = 'vb_session';

export function seedRoles() {
  for (const [name, abilities] of Object.entries(SYSTEM_ROLES)) {
    const r = repo.find('roles', { name });
    if (!r) repo.insert('roles', { name, abilities, is_system: true });
    else if (r.is_system) repo.update('roles', r.id, { abilities });
  }
}
export const roleByName = (name) => repo.find('roles', { name });

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const secureCookie = () => config.appUrl.startsWith('https://');
export function setCookie(res, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  if (secureCookie()) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), parts.join('; ')]);
}

export function userOrgs(user) {
  if (user.is_super_admin) return repo.query('organizations', 'SELECT * FROM organizations ORDER BY name');
  return repo.query('organizations', 'SELECT o.* FROM organizations o JOIN memberships m ON m.org_id = o.id WHERE m.user_id = ? ORDER BY o.name', user.id);
}

export function abilitiesFor(user, orgId) {
  if (!user) return [];
  if (user.is_super_admin) return [...ABILITIES];
  const m = q.get('SELECT r.abilities FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.user_id = ? AND m.org_id = ?', user.id, orgId);
  return m ? JSON.parse(m.abilities) : [];
}

export function createSession(req, res, user, { pending2fa = false, orgId } = {}) {
  const orgs = userOrgs(user);
  const sid = randomToken(32);
  repo.insert('sessions', {
    id: sha256(sid), user_id: user.id, org_id: orgId || orgs[0]?.id || null, pending_2fa: pending2fa,
    ip: req.ip, user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
    expires_at: new Date(Date.now() + (pending2fa ? 10 * 60000 : config.sessionTtlHours * 3600000)).toISOString(),
  });
  setCookie(res, COOKIE, sid, pending2fa ? 600 : config.sessionTtlHours * 3600);
  if (!pending2fa) repo.update('users', user.id, { last_login_at: now() });
  return sid;
}

export function destroySession(req, res) {
  const sid = parseCookies(req)[COOKIE];
  if (sid) q.run('DELETE FROM sessions WHERE id = ?', sha256(sid));
  setCookie(res, COOKIE, '', 0);
}

// ----- rate limiting for API tokens -----
const buckets = new Map();
function rateLimited(tokenId) {
  if (!config.apiRateLimit) return false;
  const minute = Math.floor(Date.now() / 60000);
  const b = buckets.get(tokenId);
  if (!b || b.minute !== minute) { buckets.set(tokenId, { minute, n: 1 }); return false; }
  return ++b.n > config.apiRateLimit;
}

/** Populate req.user / req.org / req.abilities from a session cookie or Bearer token. */
export function authenticate(req, res, next) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const tok = repo.find('api_tokens', { token_hash: sha256(auth.slice(7).trim()) });
    if (!tok || (tok.expires_at && tok.expires_at < now())) return res.status(401).json({ error: 'Invalid API token' });
    if (rateLimited(tok.id)) return res.status(429).json({ error: 'Rate limit exceeded' });
    req.user = repo.get('users', tok.user_id);
    req.org = repo.get('organizations', tok.org_id);
    req.isApi = true; req.token = tok;
    if (!req.user || !req.org) return res.status(401).json({ error: 'Invalid API token' });
    q.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), tok.id);
  } else {
    const sid = parseCookies(req)[COOKIE];
    if (sid) {
      const s = repo.get('sessions', sha256(sid));
      if (s && s.expires_at > now()) {
        req.session = s;
        if (!s.pending_2fa) {
          req.user = repo.get('users', s.user_id);
          const orgs = req.user ? userOrgs(req.user) : [];
          req.org = orgs.find((o) => o.id === s.org_id) || orgs[0] || null;
        }
      }
    }
  }
  if (req.user) req.abilities = req.org ? abilitiesFor(req.user, req.org.id) : [];
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthenticated' });
  // CSRF defence for cookie sessions: SPA always sends this header, cross-site forms cannot.
  if (!req.isApi && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-vaultbase'] !== '1') return res.status(403).json({ error: 'Missing CSRF header' });
  if (!req.org && !req.user.is_super_admin) return res.status(403).json({ error: 'You do not belong to any organization yet. Ask an administrator.' });
  next();
}

export const can = (ability) => (req, res, next) => {
  if (!req.abilities?.includes(ability)) return res.status(403).json({ error: `Missing permission: ${ability}` });
  next();
};
export const superAdmin = (req, res, next) => (req.user?.is_super_admin ? next() : res.status(403).json({ error: 'Super admin only' }));

export function createApiToken(user, orgId, name, expiresDays) {
  const raw = 'vb_' + randomToken(32);
  const row = repo.insert('api_tokens', {
    id: ulid(), user_id: user.id, org_id: orgId, name: name || 'API token', token_hash: sha256(raw),
    expires_at: expiresDays ? new Date(Date.now() + expiresDays * 86400000).toISOString() : null,
  });
  return { ...row, token: raw };
}
