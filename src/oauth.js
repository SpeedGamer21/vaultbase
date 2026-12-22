import crypto from 'node:crypto';
import { config } from './config.js';
import { repo, now } from './db.js';
import { randomToken } from './crypto.js';
import { createSession, parseCookies, setCookie, roleByName } from './auth.js';

const P = config.oauth.providers;
let oidcDiscovery = null;

async function endpoints(name) {
  if (name === 'google') return { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', userinfo: 'https://openidconnect.googleapis.com/v1/userinfo', scope: 'openid email profile' };
  if (name === 'github') return { auth: 'https://github.com/login/oauth/authorize', token: 'https://github.com/login/oauth/access_token', userinfo: 'https://api.github.com/user', scope: 'read:user user:email' };
  if (name === 'gitlab') return { auth: `${P.gitlab.host}/oauth/authorize`, token: `${P.gitlab.host}/oauth/token`, userinfo: `${P.gitlab.host}/api/v4/user`, scope: 'read_user' };
  if (name === 'oidc') {
    if (!oidcDiscovery) {
      const r = await fetch(`${P.oidc.baseUrl}/.well-known/openid-configuration`);
      if (!r.ok) throw new Error('OIDC discovery failed: HTTP ' + r.status);
      oidcDiscovery = await r.json();
    }
    return { auth: oidcDiscovery.authorization_endpoint, token: oidcDiscovery.token_endpoint, userinfo: oidcDiscovery.userinfo_endpoint, scope: [...new Set(P.oidc.scopes)].join(' ') };
  }
  throw new Error('Unknown provider');
}

export const enabledProviders = () => Object.entries(P).filter(([, p]) => p.enabled && p.clientId).map(([id, p]) => ({ id, label: p.label }));
const callbackUrl = (name) => `${config.appUrl}/oauth/${name}/callback`;

export async function redirect(req, res) {
  const name = req.params.provider;
  if (!P[name]?.enabled) return res.status(404).send('Provider not enabled');
  const ep = await endpoints(name);
  const state = randomToken(16), verifier = randomToken(32);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  setCookie(res, 'vb_oauth', JSON.stringify({ state, verifier, name }), 600);
  const qs = new URLSearchParams({ client_id: P[name].clientId, redirect_uri: callbackUrl(name), response_type: 'code', scope: ep.scope, state });
  if (name !== 'github') { qs.set('code_challenge', challenge); qs.set('code_challenge_method', 'S256'); }
  res.redirect(`${ep.auth}?${qs}`);
}

const decodeJwt = (t) => { try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()); } catch { return {}; } };

async function profile(name, tokens) {
  const ep = await endpoints(name);
  const h = { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json', 'user-agent': 'vaultbase' };
  const u = await (await fetch(ep.userinfo, { headers: h })).json();
  if (name === 'github') {
    let email = u.email, verified = false;
    const emails = await (await fetch('https://api.github.com/user/emails', { headers: h })).json().catch(() => []);
    const primary = Array.isArray(emails) ? emails.find((e) => e.primary) : null;
    if (primary) { email = primary.email; verified = primary.verified; }
    return { id: String(u.id), email, email_verified: verified, name: u.name || u.login };
  }
  if (name === 'gitlab') return { id: String(u.id), email: u.email, email_verified: !!u.confirmed_at || true, name: u.name || u.username };
  const claims = { ...decodeJwt(tokens.id_token || ''), ...u };
  return { id: String(claims.sub), email: claims.email, email_verified: claims.email_verified === true || claims.email_verified === 'true', name: claims.name || claims.preferred_username, groups: claims[P.oidc.roleClaim] || [] };
}

function mappedRole(groups) {
  const g = new Set((Array.isArray(groups) ? groups : [groups]).map(String));
  for (const role of ['admin', 'member', 'viewer']) if (P.oidc.roleMap[role].some((x) => g.has(x))) return role;
  return null;
}

export async function callback(req, res) {
  const name = req.params.provider;
  const fail = (m) => res.redirect('/#/login?error=' + encodeURIComponent(m));
  try {
    const st = JSON.parse(parseCookies(req).vb_oauth || '{}');
    setCookie(res, 'vb_oauth', '', 0);
    if (!st.state || st.state !== req.query.state || st.name !== name) return fail('Invalid OAuth state, please retry');
    if (req.query.error) return fail(String(req.query.error_description || req.query.error));
    const ep = await endpoints(name);
    const body = new URLSearchParams({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: callbackUrl(name), client_id: P[name].clientId, client_secret: P[name].clientSecret });
    if (name !== 'github') body.set('code_verifier', st.verifier);
    const tr = await fetch(ep.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body });
    const tokens = await tr.json();
    if (!tr.ok || !tokens.access_token) return fail('Token exchange failed: ' + (tokens.error_description || tokens.error || tr.status));
    const p = await profile(name, tokens);
    const trustEmail = name !== 'oidc' ? p.email_verified : (p.email_verified || P.oidc.trustEmailWithoutVerified);

    let user = null;
    const ident = repo.find('oauth_identities', { provider: name, provider_user_id: p.id });
    if (ident) user = repo.get('users', ident.user_id);
    if (!user && p.email && config.oauth.autoLinkByEmail && trustEmail) {
      user = repo.find('users', { email: p.email });
      if (user) repo.insert('oauth_identities', { user_id: user.id, provider: name, provider_user_id: p.id, email: p.email });
    }
    const orgId = config.oauth.defaultOrganizationId || repo.all('organizations', {}, 'created_at ASC', 1)[0]?.id;
    if (!user) {
      if (!P[name].autoCreateUsers) return fail('No account matches this identity. Ask an administrator to invite you.');
      if (!p.email) return fail('Your identity provider did not share an email address');
      let roleName = config.oauth.defaultRole;
      if (name === 'oidc' && (P.oidc.roleMap.admin.length || P.oidc.roleMap.member.length || P.oidc.roleMap.viewer.length)) {
        const m = mappedRole(p.groups);
        if (!m && P.oidc.roleStrict) return fail('Your groups do not grant access to Vaultbase');
        roleName = m || roleName;
      }
      user = repo.insert('users', { email: p.email, name: p.name || p.email });
      repo.insert('oauth_identities', { user_id: user.id, provider: name, provider_user_id: p.id, email: p.email });
      if (orgId) repo.insert('memberships', { user_id: user.id, org_id: orgId, role_id: (roleByName(roleName) || roleByName('member')).id });
    } else if (name === 'oidc' && orgId) {
      const m = mappedRole(p.groups);
      if (m) {
        const role = roleByName(m);
        const mem = repo.find('memberships', { user_id: user.id, org_id: orgId });
        if (mem) repo.update('memberships', mem.id, { role_id: role.id }); else repo.insert('memberships', { user_id: user.id, org_id: orgId, role_id: role.id });
      } else if (P.oidc.roleStrict) return fail('Your groups no longer grant access to Vaultbase');
    }
    createSession(req, res, user, { pending2fa: !!user.totp_enabled });
    repo.update('users', user.id, { last_login_at: now() });
    res.redirect(user.totp_enabled ? '/#/2fa' : '/#/');
  } catch (e) {
    console.error('[oauth]', e);
    fail('Sign-in failed: ' + e.message);
  }
}
