// Vaultbase SPA — no build step. DOM is built with h() so user data is never parsed as HTML.
const S = { auth: null, meta: null, cleanup: [] };

// ---------------------------------------------------------------- helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs instanceof Node || typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) { kids.unshift(attrs); attrs = {}; }
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'svg') el.innerHTML = v; // static, trusted markup only
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
const svgNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) { if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v); else el.setAttribute(k, v); }
  for (const k of kids.flat()) if (k != null) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-vaultbase': '1' }, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (r.status === 204) return null;
  const text = await r.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (r.status === 401 && !url.startsWith('/api/auth')) { S.auth = null; location.hash = '#/login'; }
  if (!r.ok) throw Object.assign(new Error(data?.error || `HTTP ${r.status}`), { status: r.status, data });
  return data;
}
api.get = (u) => api('GET', u); api.post = (u, b) => api('POST', u, b ?? {}); api.patch = (u, b) => api('PATCH', u, b); api.put = (u, b) => api('PUT', u, b); api.del = (u) => api('DELETE', u);

const can = (a) => !!S.auth?.abilities?.includes(a);
const isSuper = () => !!S.auth?.user?.is_super_admin;
function bytes(n) { if (n == null) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n); while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`; }
function ago(d) { if (!d) return '–'; const s = (Date.now() - Date.parse(d)) / 1000; const f = (v, u) => `${Math.floor(v)} ${u}${Math.floor(v) === 1 ? '' : 's'}`; if (s < 0) return 'in ' + inFuture(-s); if (s < 60) return 'just now'; if (s < 3600) return f(s / 60, 'min') + ' ago'; if (s < 86400) return f(s / 3600, 'hour') + ' ago'; return f(s / 86400, 'day') + ' ago'; }
function inFuture(s) { if (s < 3600) return Math.ceil(s / 60) + ' min'; if (s < 86400) return Math.round(s / 3600) + ' h'; return Math.round(s / 86400) + ' d'; }
const dt = (d) => (d ? new Date(d).toLocaleString() : '–');
const dur = (ms) => (ms == null ? '–' : ms < 1000 ? ms + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms / 60000) + ' min');
const typeLabel = (t) => S.meta?.db_types?.[t]?.label || t;
const short = (p) => String(p || '').split(/[\\/]/).pop();

function toast(msg, kind = '') {
  const t = h('div', { class: 'toast ' + kind }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 7000 : 3500);
}
const fail = (e) => toast(e.message || String(e), 'error');

function badge(status, label) {
  return h('span', { class: 'badge ' + status }, status === 'running' ? h('span', { class: 'spin' }) : h('span', { class: 'dot' }), label || status);
}
const typeBadge = (t) => h('span', { class: `badge type t-${t}` }, S.meta?.backup_types?.[t]?.label || t);

const ICONS = {
  dash: '<path d="M3 13h8V3H3zm10 8h8V11h-8zM3 21h8v-6H3zm10-18v6h8V3z"/>',
  server: '<path d="M4 4h16v6H4zm0 10h16v6H4z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="8" cy="7" r="1"/><circle cx="8" cy="17" r="1"/>',
  plan: '<path d="M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2zm-2 8h14v10H5z"/>',
  archive: '<path d="M3 3h18v5H3zm1 6h16v12H4zm5 3v2h6v-2z"/>',
  jobs: '<path d="M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z"/>',
  restore: '<path d="M13 3a9 9 0 0 0-9 9H1l4 4 4-4H6a7 7 0 1 1 2.05 4.95l-1.41 1.41A9 9 0 1 0 13 3zm-1 5v5l4.25 2.52.77-1.28-3.52-2.09V8z"/>',
  volume: '<path d="M12 2C7 2 3 3.8 3 6v12c0 2.2 4 4 9 4s9-1.8 9-4V6c0-2.2-4-4-9-4zm0 2c4.4 0 7 1.5 7 2s-2.6 2-7 2-7-1.5-7-2 2.6-2 7-2z"/>',
  key: '<path d="M7 14a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm5.6-4A6 6 0 1 0 12.6 14H16v3h3v-3h2v-4z"/>',
  agent: '<path d="M12 2a5 5 0 0 1 5 5v2h1a2 2 0 0 1 2 2v9H4v-9a2 2 0 0 1 2-2h1V7a5 5 0 0 1 5-5zm0 2a3 3 0 0 0-3 3v2h6V7a3 3 0 0 0-3-3z"/>',
  bell: '<path d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2zm6-6V11a6 6 0 0 0-5-5.9V4a1 1 0 0 0-2 0v1.1A6 6 0 0 0 6 11v5l-2 2v1h16v-1z"/>',
  gear: '<path d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.3 7.3 0 0 0-1.7-1L15 3h-4l-.4 2.9a7.3 7.3 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1L11 21h4l.4-2.9c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/>',
  users: '<path d="M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 9a7 7 0 0 1 14 0zm15-9a3 3 0 1 0 0-6v6zm1 9h4a6 6 0 0 0-5-5.9 8.9 8.9 0 0 1 1 5.9z"/>',
  shield: '<path d="M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5z"/>',
  org: '<path d="M3 21V7l9-4 9 4v14h-6v-6H9v6z"/>',
  user: '<path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm-9 10a9 9 0 0 1 18 0z"/>',
  log: '<path d="M6 2h9l5 5v15H6zm8 1.5V8h4.5zM8 12h8v2H8zm0 4h8v2H8z"/>',
  table: '<path d="M3 3h18v18H3zm2 2v4h6V5zm8 0v4h6V5zM5 11v8h6v-8zm8 0v8h6v-8z"/>',
  plus: '<path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  lock: '<path d="M7 10V7a5 5 0 0 1 10 0v3h1v12H6V10zm2 0h6V7a3 3 0 0 0-6 0z"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
};
const icon = (n) => { const el = s('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' }); el.innerHTML = ICONS[n] || ''; return el; };
const LOGO = '<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#2370cd"/><path d="M8 10c0-1.7 3.6-3 8-3s8 1.3 8 3v12c0 1.7-3.6 3-8 3s-8-1.3-8-3z" fill="none" stroke="#fff" stroke-width="2"/><path d="M8 10c0 1.7 3.6 3 8 3s8-1.3 8-3M8 16c0 1.7 3.6 3 8 3s8-1.3 8-3" fill="none" stroke="#fff" stroke-width="2"/><path d="m19 21 2 2 4-4" stroke="#7ee08a" stroke-width="2.2" fill="none"/></svg>';

// ---------------------------------------------------------------- modal
function modal(title, body, { actions = [], wide = false, left = [] } = {}) {
  const root = document.getElementById('modal-root');
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  const wrap = h('div', { class: 'modal-backdrop', onmousedown: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h2', title), h('button', { class: 'ghost', onclick: close, 'aria-label': 'Close' }, '✕')),
      h('div', { class: 'modal-body' }, body),
      actions.length || left.length ? h('div', { class: 'modal-foot' }, h('div', { class: 'left' }, left), actions) : null));
  root.append(wrap);
  setTimeout(() => wrap.querySelector('input:not([type=checkbox]),select,textarea')?.focus(), 30);
  return { close, el: wrap };
}
function confirmBox(message, { danger = true, ok = 'Confirm' } = {}) {
  return new Promise((resolve) => {
    const m = modal('Please confirm', h('p', message), {
      actions: [h('button', { onclick: () => { m.close(); resolve(false); } }, 'Cancel'),
        h('button', { class: danger ? 'danger' : 'primary', onclick: () => { m.close(); resolve(true); } }, ok)],
    });
  });
}
/** A button that disables itself and shows a spinner while the async handler runs. */
function act(label, fn, cls = '') {
  const b = h('button', { class: cls }, label);
  b.addEventListener('click', async (e) => {
    e.preventDefault(); if (b.disabled) return;
    b.disabled = true; const old = [...b.childNodes]; b.replaceChildren(h('span', { class: 'spin' }), ' ', label);
    try { await fn(b); } catch (err) { fail(err); } finally { b.disabled = false; b.replaceChildren(...old); }
  });
  return b;
}

// ---------------------------------------------------------------- schema forms
function schemaFields(fields, values = {}, secretsSet = {}) {
  const inputs = {};
  const row = (fd) => {
    let input;
    const v = values[fd.key] ?? fd.default ?? '';
    if (fd.type === 'bool') {
      input = h('input', { type: 'checkbox', checked: values[fd.key] ?? fd.default ?? false });
      inputs[fd.key] = input;
      return h('label', { class: 'check' }, input, h('span', fd.label), fd.help ? h('span', { class: 'help' }, ' — ', fd.help) : null);
    }
    if (fd.type === 'select') input = h('select', fd.options.map((o) => h('option', { value: o, selected: o === v ? true : null }, o)));
    else if (fd.type === 'textarea' || fd.type === 'list') input = h('textarea', { rows: fd.type === 'list' ? 3 : 5, placeholder: fd.secret && secretsSet[fd.key] ? '•••••• (unchanged — type to replace)' : fd.placeholder || '' }, fd.type === 'list' ? (Array.isArray(v) ? v.join('\n') : v) : fd.secret ? '' : v);
    else input = h('input', {
      type: fd.type === 'password' ? 'password' : fd.type === 'number' ? 'number' : 'text', value: fd.secret ? '' : v, autocomplete: fd.secret ? 'new-password' : 'off',
      placeholder: fd.secret && secretsSet[fd.key] ? '•••••• (unchanged)' : fd.placeholder || (fd.default != null ? String(fd.default) : ''),
    });
    inputs[fd.key] = input;
    return h('label', { class: 'field' }, h('span', fd.label, fd.required ? ' *' : ''), input, fd.help ? h('span', { class: 'help' }, fd.help) : null);
  };
  const basic = fields.filter((f) => !f.advanced), adv = fields.filter((f) => f.advanced);
  const el = h('div', { class: 'form' }, h('div', { class: 'form-grid' }, basic.filter((f) => f.type !== 'bool' && f.type !== 'textarea' && f.type !== 'list').map(row)),
    basic.filter((f) => f.type === 'textarea' || f.type === 'list').map(row), basic.filter((f) => f.type === 'bool').map(row),
    adv.length ? h('details', h('summary', 'Advanced'), h('div', { class: 'form', style: { marginTop: '12px' } }, h('div', { class: 'form-grid' }, adv.filter((f) => f.type !== 'bool').map(row)), adv.filter((f) => f.type === 'bool').map(row))) : null);
  const collect = () => {
    const out = {};
    for (const fd of fields) {
      const i = inputs[fd.key];
      if (fd.type === 'bool') out[fd.key] = i.checked;
      else if (fd.type === 'list') out[fd.key] = i.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      else if (fd.type === 'number') out[fd.key] = i.value === '' ? null : Number(i.value);
      else out[fd.key] = i.value;
    }
    return out;
  };
  return { el, collect, inputs };
}
const field = (label, input, help) => h('label', { class: 'field' }, h('span', label), input, help ? h('span', { class: 'help' }, help) : null);
const select = (options, value, attrs = {}) => h('select', attrs, options.map(([v, l]) => h('option', { value: v, selected: String(v) === String(value ?? '') ? true : null }, l)));

function table(columns, rows, { empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, empty);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', h('tr', columns.map((c) => h('th', { class: c.class || '' }, c.label)))),
    h('tbody', rows.map((r) => h('tr', columns.map((c) => h('td', { class: c.class || '' }, c.render ? c.render(r) : r[c.key])))))));
}
const pageHead = (title, sub, ...actions) => h('div', { class: 'page-head' }, h('div', h('h1', title), sub ? h('div', { class: 'muted' }, sub) : null), h('div', { class: 'actions' }, actions));
const card = (title, body, ...actions) => h('div', { class: 'card' }, title ? h('div', { class: 'card-head' }, h('h2', title), h('div', { class: 'actions' }, actions)) : null, body);

// ---------------------------------------------------------------- router
const ROUTES = [];
const route = (pattern, render, opts = {}) => ROUTES.push({ re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), render, ...opts });

async function render() {
  S.cleanup.forEach((f) => f()); S.cleanup = [];
  document.getElementById('modal-root').replaceChildren(); // never leave a dialog open across pages
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  if (!S.auth) S.auth = await api.get('/api/auth/state').catch(() => ({}));
  const r = ROUTES.find((x) => x.re.test(path)) || ROUTES[0];
  const params = path.match(r.re)?.groups || {};
  const app = document.getElementById('app');
  if (r.public) { app.replaceChildren(await r.render(params, query)); return; }
  if (S.auth.setup_required) return (location.hash = '#/setup');
  if (S.auth.two_factor_pending && !S.auth.user) return (location.hash = '#/2fa');
  if (!S.auth.user) return (location.hash = '#/login');
  if (!S.meta) S.meta = await api.get('/api/v1/meta');
  let main = app.querySelector('.main');
  if (!main) { app.replaceChildren(shell()); main = app.querySelector('.main'); }
  app.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('active', path === a.dataset.path || (a.dataset.path !== '/' && path.startsWith(a.dataset.path))));
  main.replaceChildren(h('div', { class: 'muted' }, 'Loading…'));
  try { main.replaceChildren(await r.render(params, query)); }
  catch (e) { main.replaceChildren(h('div', { class: 'alert error' }, e.message)); }
  window.scrollTo(0, 0);
}
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };
const refresh = () => render();
window.addEventListener('hashchange', render);

function shell() {
  const nav = (path, label, ic, show = true) => (show ? h('a', { href: '#' + path, 'data-path': path }, icon(ic), label) : null);
  const orgs = S.auth.orgs || [];
  const theme = localStorage.getItem('vb-theme'); if (theme) document.documentElement.dataset.theme = theme;
  return h('div', { class: 'shell' },
    h('aside', { class: 'sidebar' },
      h('div', { class: 'brand', svg: LOGO + '<span>Vaultbase</span>' }),
      orgs.length > 1 || isSuper() ? select(orgs.map((o) => [o.id, o.name]), S.auth.org?.id, { 'aria-label': 'Organization', onchange: async (e) => { await api.post('/api/auth/switch-org', { org_id: e.target.value }); S.auth = null; S.meta = null; document.getElementById('app').replaceChildren(); render(); } }) : null,
      h('nav', { class: 'nav' },
        nav('/', 'Dashboard', 'dash'),
        h('div', { class: 'nav-section' }, 'Backups'),
        nav('/servers', 'Database servers', 'server'), nav('/plans', 'Backup plans', 'plan'), nav('/backups', 'Backups', 'archive'),
        nav('/jobs', 'Jobs', 'jobs'), nav('/scheduled-restores', 'Scheduled restores', 'restore'), nav('/browser', 'Data browser', 'table', can('use-adminer')),
        h('div', { class: 'nav-section' }, 'Infrastructure'),
        nav('/volumes', 'Storage volumes', 'volume'), nav('/ssh', 'SSH tunnels', 'key'), nav('/agents', 'Agents', 'agent'),
        h('div', { class: 'nav-section' }, 'Configuration'),
        nav('/notifications', 'Notifications', 'bell'), nav('/settings', 'Backup settings', 'gear'),
        nav('/users', 'Users', 'users'), nav('/roles', 'Roles', 'shield'), nav('/organizations', 'Organizations', 'org', isSuper()),
        nav('/audit', 'Audit log', 'log', can('manage-users'))),
      h('div', { class: 'sidebar-foot' },
        h('div', { class: 'nav' }, nav('/profile', S.auth.user.name || S.auth.user.email, 'user')),
        h('div', { class: 'row small muted' }, S.auth.org?.name, ' · ', S.auth.role || ''),
        h('div', { class: 'row' },
          h('button', { class: 'sm ghost', title: 'Toggle theme', onclick: () => { const d = document.documentElement; const cur = d.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); d.dataset.theme = cur === 'dark' ? 'light' : 'dark'; localStorage.setItem('vb-theme', d.dataset.theme); } }, icon('moon')),
          h('a', { class: 'small', href: '/docs/api', target: '_blank' }, 'API docs'),
          h('button', { class: 'sm ghost', style: { marginLeft: 'auto' }, onclick: async () => { await api.post('/api/auth/logout'); S.auth = null; S.meta = null; document.getElementById('app').replaceChildren(); go('#/login'); } }, 'Sign out')))),
    h('main', { class: 'main' }));
}

// ---------------------------------------------------------------- auth pages
function authCard(...kids) { return h('div', { class: 'auth' }, h('div', { class: 'card' }, h('div', { class: 'brand', svg: LOGO + '<span>Vaultbase</span>' }), kids)); }
async function afterLogin() { S.auth = await api.get('/api/auth/state'); S.meta = null; document.getElementById('app').replaceChildren(); go('#/'); }

route('/login', async (_p, q) => {
  S.auth = await api.get('/api/auth/state');
  if (S.auth.setup_required) { go('#/setup'); return h('div'); }
  if (S.auth.user) { go('#/'); return h('div'); }
  const email = h('input', { type: 'email', autocomplete: 'username', required: true });
  const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div');
  const submit = async (e) => {
    e.preventDefault(); err.replaceChildren();
    try { const r = await api.post('/api/auth/login', { email: email.value, password: pw.value }); if (r.two_factor_required) go('#/2fa'); else afterLogin(); }
    catch (x) { err.replaceChildren(h('div', { class: 'alert error' }, x.message)); }
  };
  const providers = S.auth.oauth_providers || [];
  return authCard(
    q.error ? h('div', { class: 'alert error' }, q.error) : null, err,
    S.auth.oauth_only ? null : h('form', { class: 'form', onsubmit: submit },
      field('Email', email), field('Password', pw),
      h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
      S.auth.mail_configured ? h('a', { href: '#/forgot', class: 'small' }, 'Forgot password?') : null),
    providers.length && !S.auth.oauth_only ? h('div', { class: 'divider', style: { margin: '16px 0' } }, 'or') : null,
    h('div', { class: 'stack', style: { gap: '8px' } }, providers.map((p) => h('a', { class: 'btn', style: { justifyContent: 'center' }, href: `/oauth/${p.id}/redirect` }, 'Continue with ', p.label))));
}, { public: true });

route('/setup', async () => {
  const f = { name: h('input'), email: h('input', { type: 'email' }), password: h('input', { type: 'password', autocomplete: 'new-password' }), org: h('input', { value: 'Default' }) };
  const err = h('div');
  return authCard(h('h2', 'Create the first administrator'), h('p', { class: 'muted small' }, 'This account becomes the super admin.'), err,
    h('form', { class: 'form', onsubmit: async (e) => { e.preventDefault(); try { await api.post('/api/auth/setup', { name: f.name.value, email: f.email.value, password: f.password.value, org_name: f.org.value }); afterLogin(); } catch (x) { err.replaceChildren(h('div', { class: 'alert error' }, x.message)); } } },
      field('Name', f.name), field('Email', f.email), field('Password', f.password, 'At least 8 characters'), field('Organization name', f.org),
      h('button', { class: 'primary', type: 'submit' }, 'Create account')));
}, { public: true });

route('/2fa', async () => {
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123456 or a recovery code' });
  const err = h('div');
  return authCard(h('h2', 'Two-factor authentication'), h('p', { class: 'muted small' }, 'Enter the code from your authenticator app, or one of your recovery codes.'), err,
    h('form', { class: 'form', onsubmit: async (e) => { e.preventDefault(); try { await api.post('/api/auth/2fa', { code: code.value }); afterLogin(); } catch (x) { err.replaceChildren(h('div', { class: 'alert error' }, x.message)); } } },
      field('Code', code), h('button', { class: 'primary', type: 'submit' }, 'Verify'), h('a', { href: '#/login', class: 'small' }, 'Back to sign in')));
}, { public: true });

route('/forgot', async () => {
  const email = h('input', { type: 'email' }); const msg = h('div');
  return authCard(h('h2', 'Reset password'), msg, h('form', { class: 'form', onsubmit: async (e) => { e.preventDefault(); const r = await api.post('/api/auth/forgot', { email: email.value }).catch(fail); if (r) msg.replaceChildren(h('div', { class: 'alert info' }, r.message)); } },
    field('Email', email), h('button', { class: 'primary', type: 'submit' }, 'Send reset link'), h('a', { href: '#/login', class: 'small' }, 'Back to sign in')));
}, { public: true });

route('/reset', async (_p, q) => {
  const pw = h('input', { type: 'password', autocomplete: 'new-password' }); const err = h('div');
  return authCard(h('h2', 'Choose a new password'), err, h('form', { class: 'form', onsubmit: async (e) => { e.preventDefault(); try { await api.post('/api/auth/reset', { token: q.token, password: pw.value }); toast('Password updated, please sign in', 'ok'); go('#/login'); } catch (x) { err.replaceChildren(h('div', { class: 'alert error' }, x.message)); } } },
    field('New password', pw, 'At least 8 characters'), h('button', { class: 'primary', type: 'submit' }, 'Save password')));
}, { public: true });

// ---------------------------------------------------------------- dashboard
function dailyChart(daily) {
  const days = [];
  for (let i = 29; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); const row = daily.find((x) => x.day === d) || {}; days.push({ day: d, ok: row.completed || 0, failed: row.failed || 0, bytes: row.bytes || 0 }); }
  const W = 760, H = 220, L = 36, B = 24, T = 10, plotH = H - B - T, plotW = W - L - 8;
  const max = Math.max(4, ...days.map((d) => d.ok + d.failed));
  const step = Math.ceil(max / 4); const top = step * 4;
  const y = (v) => T + plotH - (v / top) * plotH;
  const band = plotW / days.length, bw = Math.min(16, band * 0.62);
  const topRound = (x, yTop, w, hgt, r = 4) => { r = Math.min(r, hgt, w / 2); const yb = yTop + hgt; return `M${x},${yb}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yb}Z`; };
  const tip = h('div', { class: 'tooltip', style: { display: 'none' } });
  const wrap = h('div', { class: 'viz' });
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Backups per day over the last 30 days, completed and failed' });
  for (let i = 0; i <= 4; i++) { const v = i * step; svg.append(s('line', { class: i ? 'gridline' : 'baseline', x1: L, x2: W - 8, y1: y(v), y2: y(v) }), s('text', { class: 'tick', x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, v)); }
  days.forEach((d, i) => {
    const x = L + i * band + (band - bw) / 2;
    const okH = (d.ok / top) * plotH, fH = (d.failed / top) * plotH;
    if (d.ok) svg.append(s('path', { class: 'bar-ok', d: d.failed ? `M${x},${y(0)}h${bw}v${-okH}h${-bw}Z` : topRound(x, y(0) - okH, bw, okH) }));
    if (d.failed) svg.append(s('path', { class: 'bar-fail', d: topRound(x, y(0) - okH - fH - (d.ok ? 2 : 0), bw, fH) }));
    if (i % 5 === 4 || i === 0) svg.append(s('text', { class: 'tick', x: x + bw / 2, y: H - 6, 'text-anchor': 'middle' }, new Date(d.day + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })));
    svg.append(s('rect', {
      class: 'hit', x: L + i * band, y: T, width: band, height: plotH,
      onmouseenter: () => {
        const rect = svg.getBoundingClientRect(), sc = rect.width / W;
        tip.replaceChildren(h('b', new Date(d.day + 'T00:00:00').toLocaleDateString()), h('div', `${d.ok} completed · ${d.failed} failed`), h('div', { class: 'muted' }, bytes(d.bytes) + ' stored'));
        tip.style.left = (x + bw / 2) * sc + 'px'; tip.style.top = (y(d.ok + d.failed) - 4) * sc + 'px'; tip.style.display = 'block';
      },
      onmouseleave: () => { tip.style.display = 'none'; },
    }));
  });
  wrap.append(svg, tip);
  const tableView = table([{ label: 'Day', key: 'day' }, { label: 'Completed', key: 'ok', class: 'num right' }, { label: 'Failed', key: 'failed', class: 'num right' }, { label: 'Stored', render: (r) => bytes(r.bytes), class: 'num right' }], days.filter((d) => d.ok || d.failed).reverse(), { empty: 'No backups in the last 30 days.' });
  tableView.style.display = 'none';
  const toggle = h('button', { class: 'sm ghost', onclick: () => { const show = tableView.style.display === 'none'; tableView.style.display = show ? '' : 'none'; wrap.style.display = show ? 'none' : ''; toggle.textContent = show ? 'Chart view' : 'Table view'; } }, 'Table view');
  return card('Backups per day', h('div', { class: 'stack', style: { gap: '8px' } },
    h('div', { class: 'legend' }, h('span', h('i', { style: { background: 'var(--series-1)' } }), 'Completed'), h('span', h('i', { style: { background: 'var(--crit)' } }), 'Failed')), wrap, tableView), toggle);
}

route('/', async () => {
  const d = await api.get('/api/v1/dashboard');
  const t = d.totals || {}; const l = d.last24h || {};
  const saved = t.raw ? Math.max(0, 1 - t.bytes / t.raw) : 0;
  const tile = (label, value, sub, extra) => h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: 'sub' }, sub) : null, extra);
  const types = ['full', 'incremental', 'differential', 'snapshot'];
  const maxBytes = Math.max(1, ...d.by_type.map((x) => x.bytes));
  const iv = setInterval(() => { if (location.hash === '' || location.hash === '#/') api.get('/api/v1/dashboard').catch(() => {}); }, 60000);
  S.cleanup.push(() => clearInterval(iv));
  return h('div', { class: 'stack' },
    pageHead('Dashboard', S.auth.org?.name),
    d.missing ? h('div', { class: 'alert warn row' }, h('b', `${d.missing} backup file(s) are missing`), ' from every volume they were stored on.', h('a', { href: '#/backups?file_missing=1' }, 'Review'), h('span', { class: 'grow' })) : null,
    h('div', { class: 'tiles' },
      tile('Database servers', d.servers, `${d.plans} backup plan${d.plans === 1 ? '' : 's'} · ${d.volumes} volume${d.volumes === 1 ? '' : 's'}`),
      tile('Stored backups', t.n, bytes(t.bytes) + ' on disk'),
      tile('Last 24 hours', h('span', l.completed || 0, h('span', { class: 'muted', style: { fontSize: '15px', fontWeight: 500 } }, ' ok')), `${l.failed || 0} failed · ${l.running || 0} in progress`),
      tile('Space saved', Math.round(saved * 100) + '%', `${bytes(t.raw)} of dumps → ${bytes(t.bytes)} (delta + compression)`),
      tile('Missing files', d.missing, 'checked daily', can('run-backups') ? h('div', { style: { marginTop: '6px' } }, act('Verify now', async () => { const j = await api.post('/api/v1/verify-files'); toast('Verification started'); go('#/jobs/' + j.id); }, 'sm')) : null),
      tile('Agents online', `${d.agents?.online || 0}/${d.agents?.n || 0}`, 'remote workers')),
    dailyChart(d.daily),
    h('div', { class: 'grid-2' },
      card('By backup type', table([
        { label: 'Type', render: (r) => typeBadge(r.backup_type) }, { label: 'Count', key: 'n', class: 'num right' },
        { label: 'Stored', render: (r) => h('div', { class: 'row', style: { justifyContent: 'flex-end' } }, h('div', { class: 'meter', 'aria-hidden': 'true' }, h('span', { style: { width: (r.bytes / maxBytes) * 100 + '%' } })), bytes(r.bytes)), class: 'num right' },
        { label: 'Dump size', render: (r) => bytes(r.raw), class: 'num right' },
      ], types.map((ty) => d.by_type.find((x) => x.backup_type === ty)).filter(Boolean), { empty: 'No backups yet — create a backup plan.' })),
      card('Upcoming scheduled backups', table([
        { label: 'Plan', render: (r) => h('a', { href: '#/plans' }, r.plan) }, { label: 'Type', render: (r) => typeBadge(r.type) },
        { label: 'Next run', render: (r) => h('span', { title: dt(r.next) }, ago(r.next)) },
      ], d.upcoming, { empty: 'No schedules.' }))),
    card('Recent jobs', jobsTable(d.recent_jobs), h('a', { href: '#/jobs', class: 'small' }, 'All jobs')));
});

// ---------------------------------------------------------------- servers
async function serverForm(existing) {
  const [ssh, agents] = await Promise.all([api.get('/api/v1/database-server-ssh-configs'), api.get('/api/v1/agents')]);
  const types = Object.entries(S.meta.db_types);
  const typeSel = select(types.map(([k, v]) => [k, v.label]), existing?.type || 'mysql', { disabled: !!existing });
  const name = h('input', { value: existing?.name || '' });
  const sshSel = select([['', 'Direct connection'], ...ssh.map((x) => [x.id, `SSH: ${x.name} (${x.username}@${x.host})`])], existing?.ssh_config_id);
  const agentSel = select([['', 'Vaultbase worker (this server)'], ...agents.map((a) => [a.id, `Agent: ${a.name}`])], existing?.agent_id);
  const holder = h('div'); let form;
  const draw = () => {
    const def = S.meta.db_types[typeSel.value];
    const vals = existing ? { ...existing.options, host: existing.host, port: existing.port, username: existing.username } : {};
    form = schemaFields(def.fields, vals, existing?.secrets_set || {});
    holder.replaceChildren(form.el, h('div', { class: 'help' }, `Snapshot: ${def.snapshot}`, def.native.length ? ` · Native incremental: ${def.nativeNote}` : ' · Incremental/differential via the universal delta strategy.'));
  };
  typeSel.onchange = draw; draw();
  const result = h('div');
  const body = () => ({ id: existing?.id, type: typeSel.value, name: name.value, ssh_config_id: sshSel.value || null, agent_id: agentSel.value || null, ...form.collect() });
  const m = modal(existing ? 'Edit database server' : 'Add database server', h('div', { class: 'form' },
    h('div', { class: 'form-grid' }, field('Engine', typeSel), field('Name', name)), holder,
    h('div', { class: 'form-grid' }, field('Connect through', sshSel, 'Tunnel opened for each backup/restore'), field('Executed by', agentSel, 'Agents run jobs next to databases Vaultbase cannot reach')), result), {
    left: [act('Test connection', async () => {
      const r = await api.post('/api/v1/database-servers/test', body());
      result.replaceChildren(r.ok ? h('div', { class: 'alert info' }, '✓ Connected: ', r.version) : h('div', { class: 'alert error' }, r.error, r.logs?.length ? h('pre', { style: { marginTop: '8px' } }, r.logs.join('\n')) : null));
    })],
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => {
      const b = body();
      const saved = existing ? await api.patch(`/api/v1/database-servers/${existing.id}`, b) : await api.post('/api/v1/database-servers', b);
      m.close(); toast('Server saved', 'ok');
      if (!existing) go('#/servers/' + saved.id); else refresh();
    }, 'primary')],
    wide: true,
  });
}

route('/servers', async () => {
  const list = await api.get('/api/v1/database-servers');
  return h('div', { class: 'stack' },
    pageHead('Database servers', 'MySQL, MariaDB, PostgreSQL, SQL Server, MongoDB, SQLite, Firebird, Redis and Valkey', can('manage-database-servers') ? h('button', { class: 'primary', onclick: () => serverForm() }, icon('plus'), 'Add server') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'Name', render: (r) => h('a', { href: '#/servers/' + r.id }, r.name) },
      { label: 'Engine', render: (r) => typeLabel(r.type) },
      { label: 'Location', render: (r) => h('span', { class: 'mono small' }, r.type === 'sqlite' ? `${(r.options?.paths || []).length} file(s)` : `${r.host}:${r.port}`) },
      { label: 'Via', render: (r) => [r.ssh_config_id ? h('span', { class: 'badge' }, 'SSH') : null, r.agent_id ? h('span', { class: 'badge' }, 'Agent') : null] },
      { label: 'Backups', render: (r) => `${r.stats.n} · ${bytes(r.stats.bytes)}`, class: 'num' },
      { label: 'Last backup', render: (r) => ago(r.stats.last) },
      { label: '', class: 'right', render: (r) => h('div', { class: 'actions' },
        act('Test', async () => { const t = await api.post(`/api/v1/database-servers/${r.id}/test`); t.ok ? toast('✓ ' + t.version, 'ok') : toast(t.error, 'error'); }, 'sm'),
        can('manage-database-servers') ? h('button', { class: 'sm', onclick: () => serverForm(r) }, 'Edit') : null,
        can('manage-database-servers') ? act('Delete', async () => { if (await confirmBox(`Delete server "${r.name}" and its backup plans? Existing backups are kept.`)) { await api.del('/api/v1/database-servers/' + r.id); refresh(); } }, 'sm danger') : null) },
    ], list, { empty: 'No database servers yet. Add your first one to start backing up.' })));
});

route('/servers/:id', async ({ id }) => {
  const [srv, plans, snaps] = await Promise.all([api.get('/api/v1/database-servers/' + id), api.get('/api/v1/backup-plans?server_id=' + id), api.get(`/api/v1/snapshots?server_id=${id}&per_page=15`)]);
  const def = S.meta.db_types[srv.type];
  const dbBox = h('div', { class: 'muted' }, 'Loading databases…');
  api.get(`/api/v1/database-servers/${id}/databases`).then((dbs) => dbBox.replaceChildren(dbs.length ? h('div', { class: 'checks' }, dbs.map((d) => h('span', { class: 'badge' }, short(d)))) : h('span', { class: 'muted' }, 'No databases found'))).catch((e) => dbBox.replaceChildren(h('div', { class: 'alert error' }, e.message)));
  return h('div', { class: 'stack' },
    pageHead(srv.name, `${def.label} · ${srv.type === 'sqlite' ? 'local files' : srv.host + ':' + srv.port}`,
      can('use-adminer') && def.browse ? h('a', { class: 'btn', href: '#/browser?server=' + id }, icon('table'), 'Browse data') : null,
      can('manage-database-servers') ? h('button', { onclick: () => serverForm(srv) }, 'Edit') : null,
      can('manage-database-servers') ? h('button', { class: 'primary', onclick: () => planForm(null, srv.id) }, icon('plus'), 'New backup plan') : null),
    h('div', { class: 'grid-2' },
      card('Connection', h('dl', { class: 'kv' },
        h('dt', 'Engine'), h('dd', def.label), h('dt', 'Username'), h('dd', srv.username || '–'),
        h('dt', 'Restore'), h('dd', def.restore === true ? 'Supported' : def.restore === 'logical' ? 'Logical format only' : 'No'),
        h('dt', 'Snapshot'), h('dd', def.snapshot),
        h('dt', 'Native incrementals'), h('dd', def.native.length ? def.nativeNote : 'Not available — delta strategy is used'))),
      card('Databases', dbBox)),
    card('Backup plans', plansTable(plans, { [srv.id]: srv })),
    card('Recent backups', snapshotsTable(snaps.data), h('a', { class: 'small', href: '#/backups?server_id=' + id }, 'All backups')));
});

// ---------------------------------------------------------------- plans
const CRON_PRESETS = [['0 * * * *', 'Hourly'], ['0 */6 * * *', 'Every 6 hours'], ['0 2 * * *', 'Daily 02:00'], ['0 2 * * 1-6', 'Mon–Sat 02:00'], ['0 2 * * 0', 'Sunday 02:00'], ['0 3 1 * *', 'Monthly (1st)']];

function retentionText(r) {
  if (!r || r.mode === 'none') return 'Keep forever';
  if (r.mode === 'simple') return `${r.days} days`;
  if (r.mode === 'count') return `Last ${r.count}`;
  return `GFS ${r.recent_hours ?? 24}h·${r.daily ?? 7}d·${r.weekly ?? 4}w·${r.monthly ?? 12}m${r.yearly ? '·' + r.yearly + 'y' : ''}`;
}
function plansTable(plans, servers) {
  return table([
    { label: 'Plan', render: (p) => h('div', h('b', p.name), p.enabled ? null : h('span', { class: 'badge warn', style: { marginLeft: '6px' } }, 'paused')) },
    { label: 'Server', render: (p) => servers[p.server_id] ? h('a', { href: '#/servers/' + p.server_id }, servers[p.server_id].name) : '–' },
    { label: 'Databases', render: (p) => p.databases.map(short).join(', ') },
    { label: 'Strategy', render: (p) => h('span', { class: 'small' }, p.strategy, ' · ', p.compression, p.encrypted ? ' · 🔒' : '') },
    { label: 'Schedules', render: (p) => p.schedules.length ? h('div', { class: 'stack', style: { gap: '3px' } }, p.schedules.map((sc) => h('div', { class: 'row small' }, typeBadge(sc.type), h('code', sc.cron), h('span', { class: 'muted' }, sc.next ? 'next ' + ago(sc.next) : '')))) : h('span', { class: 'muted' }, 'Manual only') },
    { label: 'Retention', render: (p) => h('span', { class: 'small' }, retentionText(p.retention), p.retention?.snapshots_keep ? ` · ${p.retention.snapshots_keep} snapshots` : '') },
    { label: '', class: 'right', render: (p) => h('div', { class: 'actions' },
      can('run-backups') ? h('button', { class: 'sm primary', onclick: () => runModal(p) }, icon('play'), 'Run') : null,
      can('manage-database-servers') ? h('button', { class: 'sm', onclick: () => planForm(p) }, 'Edit') : null,
      can('manage-database-servers') ? act('Delete', async () => { if (await confirmBox(`Delete plan "${p.name}"? Its backups are kept.`)) { await api.del('/api/v1/backup-plans/' + p.id); refresh(); } }, 'sm danger') : null) },
  ], plans, { empty: 'No backup plans yet.' });
}

function runModal(plan) {
  const types = Object.entries(S.meta.backup_types);
  let chosen = 'full';
  const radios = h('div', { class: 'stack', style: { gap: '8px' } }, types.map(([k, v]) => h('label', { class: 'check', style: { alignItems: 'flex-start' } },
    h('input', { type: 'radio', name: 'bt', value: k, checked: k === 'full', onchange: () => (chosen = k) }), h('div', typeBadge(k), h('div', { class: 'help' }, v.help)))));
  const dbChecks = plan.databases.map((d) => h('input', { type: 'checkbox', checked: true, value: d }));
  const m = modal(`Run "${plan.name}" now`, h('div', { class: 'form' }, field('Backup type', radios),
    plan.databases.length > 1 ? field('Databases', h('div', { class: 'checks' }, plan.databases.map((d, i) => h('label', { class: 'check' }, dbChecks[i], short(d))))) : null,
    h('div', { class: 'help' }, 'Incremental/differential backups automatically run as a full backup when the chain has no full yet.')), {
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Start backup', async () => {
      const jobs = await api.post(`/api/v1/backup-plans/${plan.id}/run`, { type: chosen, databases: dbChecks.filter((c) => c.checked).map((c) => c.value) });
      m.close(); toast(`${jobs.length} backup job(s) queued`, 'ok');
      go(jobs.length === 1 ? '#/jobs/' + jobs[0].id : '#/jobs');
    }, 'primary')],
  });
}

async function planForm(existing, serverId) {
  const [servers, volumes, settings] = await Promise.all([api.get('/api/v1/database-servers'), api.get('/api/v1/volumes'), api.get('/api/v1/settings')]);
  if (!servers.length) return toast('Add a database server first', 'error');
  if (!volumes.length) return toast('Add a storage volume first', 'error');
  const p = existing || { server_id: serverId || servers[0].id, databases: [], volume_ids: [volumes[0].id], compression: settings.default_compression, encrypted: false, strategy: 'delta',
    schedules: [{ type: 'full', cron: '0 2 * * 0' }, { type: 'differential', cron: '0 2 * * 1-6' }, { type: 'incremental', cron: '0 */6 * * *' }],
    retention: { mode: 'gfs', recent_hours: 24, daily: 7, weekly: 4, monthly: 12, yearly: 0, snapshots_keep: 4 }, options: {}, enabled: true, timeout_minutes: 360 };
  const serverSel = select(servers.map((x) => [x.id, `${x.name} (${typeLabel(x.type)})`]), p.server_id, { disabled: !!existing });
  const name = h('input', { value: p.name || '' });
  // databases
  let selected = new Set(p.databases);
  const dbList = h('div', { class: 'checks' });
  const manual = h('input', { placeholder: 'Add a database name or path, press Enter' });
  const drawDbs = (available = []) => {
    const all = [...new Set([...available, ...selected])];
    dbList.replaceChildren(...(all.length ? all.map((d) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: selected.has(d), onchange: (e) => (e.target.checked ? selected.add(d) : selected.delete(d)) }), short(d))) : [h('span', { class: 'muted small' }, 'No databases selected')]));
  };
  manual.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (manual.value.trim()) { selected.add(manual.value.trim()); manual.value = ''; drawDbs(); } } });
  const loadDbs = async () => { dbList.replaceChildren(h('span', { class: 'muted small' }, 'Loading…')); try { const d = await api.get(`/api/v1/database-servers/${serverSel.value}/databases`); if (!existing && !selected.size) d.forEach((x) => selected.add(x)); drawDbs(d); } catch (e) { drawDbs(); toast(e.message, 'error'); } };
  serverSel.onchange = () => { selected = new Set(); loadDbs(); drawStrategy(); };
  // volumes
  const volChecks = volumes.map((v) => h('input', { type: 'checkbox', value: v.id, checked: p.volume_ids.includes(v.id) }));
  // compression / strategy
  const comp = select(S.meta.compressions.map((c) => [c, c]), p.compression);
  const enc = h('input', { type: 'checkbox', checked: p.encrypted });
  const strat = h('select'); const stratHelp = h('div', { class: 'help' });
  const drawStrategy = () => {
    const srv = servers.find((x) => x.id === serverSel.value); const def = S.meta.db_types[srv.type];
    strat.replaceChildren(...Object.entries(S.meta.strategies).filter(([k]) => k === 'delta' || def.native.length).map(([k, v]) => h('option', { value: k, selected: k === p.strategy ? true : null }, v.label)));
    const upd = () => { stratHelp.textContent = strat.value === 'native' ? def.nativeNote : S.meta.strategies.delta.help; };
    strat.onchange = upd; upd();
    excl.closest('label').style.display = def.excludeTables ? '' : 'none';
  };
  // schedules
  const schedRows = h('div', { class: 'stack', style: { gap: '8px' } });
  const addSched = (sc = { type: 'incremental', cron: '0 * * * *' }) => {
    const ty = select(Object.entries(S.meta.backup_types).map(([k, v]) => [k, v.label]), sc.type, { style: { width: '150px' } });
    const cron = h('input', { value: sc.cron, class: 'mono', style: { width: '160px' } });
    const preset = select([['', 'Presets…'], ...CRON_PRESETS], '', { style: { width: '150px' }, onchange: (e) => { if (e.target.value) { cron.value = e.target.value; e.target.value = ''; showNext(); } } });
    const next = h('span', { class: 'help' });
    const showNext = async () => { try { const n = await api.get('/api/v1/backup-plans/cron/next?cron=' + encodeURIComponent(cron.value)); next.textContent = 'next: ' + n.slice(0, 2).map((x) => new Date(x).toLocaleString()).join(', '); } catch { next.textContent = '⚠ invalid cron'; } };
    cron.addEventListener('change', showNext); showNext();
    const row = h('div', { class: 'row' }, ty, cron, preset, h('button', { class: 'sm ghost', onclick: (e) => { e.preventDefault(); row.remove(); } }, '✕'), next);
    row.collect = () => ({ type: ty.value, cron: cron.value.trim() });
    schedRows.append(row);
  };
  p.schedules.forEach(addSched);
  // retention
  const r = p.retention || {};
  const rmode = select([['gfs', 'Grandfather-father-son (GFS)'], ['simple', 'Keep N days'], ['count', 'Keep last N restore points'], ['none', 'Keep forever']], r.mode || 'gfs');
  const num = (v, d) => h('input', { type: 'number', min: 0, value: v ?? d, style: { width: '90px' } });
  const R = { recent_hours: num(r.recent_hours, 24), daily: num(r.daily, 7), weekly: num(r.weekly, 4), monthly: num(r.monthly, 12), yearly: num(r.yearly, 0), days: num(r.days, 30), count: num(r.count, 10), snapshots_keep: num(r.snapshots_keep, 0) };
  const rBox = h('div', { class: 'row' });
  const drawR = () => {
    const m = rmode.value; const lab = (t, i) => h('label', { class: 'field' }, h('span', { class: 'small' }, t), i);
    rBox.replaceChildren(...(m === 'gfs' ? [lab('All within (h)', R.recent_hours), lab('Daily', R.daily), lab('Weekly', R.weekly), lab('Monthly', R.monthly), lab('Yearly', R.yearly)] : m === 'simple' ? [lab('Days', R.days)] : m === 'count' ? [lab('Restore points', R.count)] : []), lab('Snapshots to keep (0 = all)', R.snapshots_keep));
  };
  rmode.onchange = drawR; drawR();
  const excl = h('textarea', { rows: 2, placeholder: 'logs, sessions, cache_*' }, p.options?.exclude_tables || '');
  const flags = h('input', { value: p.options?.extra_flags || '', class: 'mono', placeholder: '--no-tablespaces' });
  const preview = h('pre', { style: { display: 'none' } });
  const timeout = h('input', { type: 'number', value: p.timeout_minutes, min: 1 });
  const enabled = h('input', { type: 'checkbox', checked: p.enabled });

  const body = h('div', { class: 'form' },
    h('div', { class: 'form-grid' }, field('Database server', serverSel), field('Plan name', name)),
    h('fieldset', h('legend', 'Databases'), dbList, h('div', { class: 'row' }, manual, h('button', { class: 'sm', onclick: (e) => { e.preventDefault(); loadDbs(); } }, 'Reload from server'))),
    h('fieldset', h('legend', 'Storage'), h('div', { class: 'checks' }, volumes.map((v, i) => h('label', { class: 'check' }, volChecks[i], v.name, h('span', { class: 'muted small' }, `(${v.type})`)))),
      h('div', { class: 'help' }, 'Each backup is copied to every selected volume.'),
      h('div', { class: 'form-grid' }, field('Compression', comp), field('Strategy', strat)), stratHelp,
      h('label', { class: 'check' }, enc, 'Encrypt backups (AES-256-GCM with BACKUP_ENCRYPTION_KEY)')),
    h('fieldset', h('legend', 'Schedules'), h('div', { class: 'help' }, 'Combine types, e.g. weekly full + daily differential + hourly incremental. Cron is evaluated in ', S.meta.timezone, '.'), schedRows,
      h('div', h('button', { class: 'sm', onclick: (e) => { e.preventDefault(); addSched(); } }, icon('plus'), 'Add schedule'))),
    h('fieldset', h('legend', 'Retention (per database, chain-aware)'), field('Policy', rmode), rBox,
      h('div', { class: 'help' }, 'A full or differential is never deleted while a kept restore point depends on it. Locked backups are never deleted.')),
    h('details', h('summary', 'Advanced'), h('div', { class: 'form', style: { marginTop: '12px' } },
      field('Exclude tables', excl, 'Comma or newline separated (MySQL, MariaDB, PostgreSQL)'),
      field('Extra dump flags', flags, 'Appended to the dump command'),
      h('div', h('button', { class: 'sm', onclick: async (e) => { e.preventDefault(); const r2 = await api.post(`/api/v1/database-servers/${serverSel.value}/preview`, { database: [...selected][0], options: { exclude_tables: excl.value, extra_flags: flags.value } }); preview.style.display = ''; preview.textContent = r2.command || r2.error; } }, 'Preview command')), preview,
      h('div', { class: 'form-grid' }, field('Timeout (minutes)', timeout)), h('label', { class: 'check' }, enabled, 'Schedules enabled'))));
  drawStrategy();
  if (existing) drawDbs(); else loadDbs();
  const m = modal(existing ? 'Edit backup plan' : 'New backup plan', body, {
    wide: true,
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save plan', async () => {
      const mode = rmode.value; const n = (k) => Number(R[k].value || 0);
      const retention = mode === 'gfs' ? { mode, recent_hours: n('recent_hours'), daily: n('daily'), weekly: n('weekly'), monthly: n('monthly'), yearly: n('yearly'), snapshots_keep: n('snapshots_keep') }
        : mode === 'simple' ? { mode, days: n('days'), snapshots_keep: n('snapshots_keep') } : mode === 'count' ? { mode, count: n('count'), snapshots_keep: n('snapshots_keep') } : { mode, snapshots_keep: n('snapshots_keep') };
      const b = {
        server_id: serverSel.value, name: name.value || undefined, databases: [...selected], volume_ids: volChecks.filter((c) => c.checked).map((c) => c.value),
        compression: comp.value, encrypted: enc.checked, strategy: strat.value, schedules: [...schedRows.children].map((x) => x.collect()),
        retention, options: { exclude_tables: excl.value || undefined, extra_flags: flags.value || undefined }, timeout_minutes: Number(timeout.value), enabled: enabled.checked,
      };
      if (existing) await api.patch('/api/v1/backup-plans/' + existing.id, b); else await api.post('/api/v1/backup-plans', b);
      m.close(); toast('Plan saved', 'ok'); refresh();
    }, 'primary')],
  });
}

route('/plans', async () => {
  const [plans, servers] = await Promise.all([api.get('/api/v1/backup-plans'), api.get('/api/v1/database-servers')]);
  const map = Object.fromEntries(servers.map((x) => [x.id, x]));
  return h('div', { class: 'stack' },
    pageHead('Backup plans', 'What to back up, where, how often and for how long', can('manage-database-servers') ? h('button', { class: 'primary', onclick: () => planForm() }, icon('plus'), 'New plan') : null),
    h('div', { class: 'card flush' }, plansTable(plans, map)));
});

// ---------------------------------------------------------------- backups
function copiesCell(r) {
  return h('div', { class: 'row' }, (r.copies || []).map((c) => h('span', { class: 'badge ' + c.status, title: c.error || c.path }, c.volume_name || 'deleted volume')));
}
function snapshotsTable(rows, { selectable = null } = {}) {
  const cols = [
    { label: 'Created', render: (r) => h('a', { href: '#/backups/' + r.id, title: dt(r.created_at) }, ago(r.created_at)) },
    { label: 'Server / database', render: (r) => h('div', h('div', r.server_name), h('div', { class: 'muted small mono' }, short(r.database_name))) },
    { label: 'Type', render: (r) => h('div', { class: 'row' }, typeBadge(r.backup_type), r.method ? h('span', { class: 'muted small' }, r.method) : null) },
    { label: 'Status', render: (r) => h('div', { class: 'row' }, badge(r.status), r.file_missing ? badge('missing', 'file missing') : null, r.locked ? h('span', { title: 'Locked', class: 'muted' }, icon('lock')) : null) },
    { label: 'Size', class: 'num right', render: (r) => h('div', { title: r.raw_size ? `dump ${bytes(r.raw_size)}` : '' }, bytes(r.size)) },
    { label: 'Copies', render: copiesCell },
    { label: '', class: 'right', render: (r) => h('div', { class: 'actions' },
      r.status === 'completed' && can('operate-restores') ? h('button', { class: 'sm', onclick: () => restoreModal(r) }, 'Restore') : null,
      r.status === 'completed' && can('download-snapshots') ? h('a', { class: 'btn sm', href: `/api/v1/snapshots/${r.id}/download` }, 'Download') : null) },
  ];
  if (selectable) cols.unshift({ label: h('input', { type: 'checkbox', 'aria-label': 'Select all', onchange: (e) => { document.querySelectorAll('input[data-snap]').forEach((c) => { c.checked = e.target.checked; c.dispatchEvent(new Event('change')); }); } }), render: (r) => h('input', { type: 'checkbox', 'data-snap': r.id, checked: selectable.has(r.id), onchange: (e) => (e.target.checked ? selectable.add(r.id) : selectable.delete(r.id)) }) });
  return table(cols, rows, { empty: 'No backups match.' });
}

async function deleteWithCascade(ids, { filters } = {}) {
  const run = (cascade) => (ids.length === 1 && !filters ? api.del(`/api/v1/snapshots/${ids[0]}${cascade ? '?cascade=true' : ''}`) : api.post('/api/v1/snapshots/bulk-delete', { ids, filters, cascade }));
  try { return await run(false); }
  catch (e) {
    if (e.status !== 409) throw e;
    if (!(await confirmBox(e.message + ' Delete the dependent backups too?', { ok: 'Delete chain' }))) return null;
    return run(true);
  }
}

route('/backups', async (_p, q) => {
  const [servers] = await Promise.all([api.get('/api/v1/database-servers')]);
  const qs = new URLSearchParams(q); if (!qs.get('per_page')) qs.set('per_page', '50');
  const res = await api.get('/api/v1/snapshots?' + qs);
  const selected = new Set();
  const setQ = (k, v) => { const n = new URLSearchParams(q); if (v) n.set(k, v); else n.delete(k); n.delete('page'); go('#/backups?' + n); };
  const search = h('input', { placeholder: 'Search server, database, file…', value: q.search || '', style: { width: '240px' }, onkeydown: (e) => { if (e.key === 'Enter') setQ('search', e.target.value); } });
  const pageNo = Number(q.page || 1), pages = Math.max(1, Math.ceil(res.total / res.per_page));
  return h('div', { class: 'stack' },
    pageHead('Backups', `${res.total} backup${res.total === 1 ? '' : 's'}`,
      can('delete-snapshots') ? act('Delete selected', async () => {
        if (!selected.size) return toast('Select backups first');
        if (!(await confirmBox(`Delete ${selected.size} backup(s) from all volumes?`))) return;
        const r = await deleteWithCascade([...selected]); if (r) { toast(`${r.queued} deletion(s) queued${r.skipped ? `, ${r.skipped} locked/in-progress skipped` : ''}`); refresh(); }
      }, 'danger') : null,
      can('delete-snapshots') && Object.keys(q).some((k) => !['page', 'per_page'].includes(k)) ? act('Delete all matching', async () => {
        if (!(await confirmBox(`Delete all ${res.total} backups matching the current filters?`))) return;
        const { page, per_page, ...filters } = q; const r = await deleteWithCascade([], { filters }); if (r) { toast(`${r.queued} deletion(s) queued`); refresh(); }
      }, 'danger') : null),
    h('div', { class: 'row' }, search,
      select([['', 'All servers'], ...servers.map((x) => [x.id, x.name])], q.server_id, { style: { width: '180px' }, onchange: (e) => setQ('server_id', e.target.value) }),
      select([['', 'All types'], ...Object.entries(S.meta.backup_types).map(([k, v]) => [k, v.label])], q.backup_type, { style: { width: '150px' }, onchange: (e) => setQ('backup_type', e.target.value) }),
      select([['', 'Any status'], ...['completed', 'failed', 'running', 'pending', 'cancelled', 'deleting'].map((x) => [x, x])], q.status, { style: { width: '140px' }, onchange: (e) => setQ('status', e.target.value) }),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: q.file_missing === '1', onchange: (e) => setQ('file_missing', e.target.checked ? '1' : '') }), 'File missing'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: q.locked === '1', onchange: (e) => setQ('locked', e.target.checked ? '1' : '') }), 'Locked')),
    h('div', { class: 'card flush' }, snapshotsTable(res.data, { selectable: can('delete-snapshots') ? selected : null })),
    pages > 1 ? h('div', { class: 'row' }, h('button', { disabled: pageNo <= 1, onclick: () => { const n = new URLSearchParams(q); n.set('page', pageNo - 1); go('#/backups?' + n); } }, '‹ Prev'),
      h('span', { class: 'muted' }, `Page ${pageNo} / ${pages}`), h('button', { disabled: pageNo >= pages, onclick: () => { const n = new URLSearchParams(q); n.set('page', pageNo + 1); go('#/backups?' + n); } }, 'Next ›')) : null);
});

route('/backups/:id', async ({ id }) => {
  const sn = await api.get('/api/v1/snapshots/' + id);
  const stats = sn.meta?.stats;
  return h('div', { class: 'stack' },
    pageHead(`${S.meta.backup_types[sn.backup_type]?.label || sn.backup_type} backup`, `${sn.server_name} / ${sn.database_name}`,
      sn.status === 'completed' && can('operate-restores') ? h('button', { class: 'primary', onclick: () => restoreModal(sn) }, icon('restore'), 'Restore') : null,
      sn.status === 'completed' && can('download-snapshots') ? h('a', { class: 'btn', href: `/api/v1/snapshots/${id}/download` }, 'Download archive') : null,
      sn.status === 'completed' && can('download-snapshots') ? h('a', { class: 'btn', href: `/api/v1/snapshots/${id}/download?format=raw`, title: 'Decrypted, decompressed and (for delta chains) reconstructed — ready for native tools' }, 'Download restorable dump') : null,
      can('delete-snapshots') ? act(sn.locked ? 'Unlock' : 'Lock', async () => { await api.post(`/api/v1/snapshots/${id}/lock`, { locked: !sn.locked }); refresh(); }) : null,
      can('delete-snapshots') ? act('Delete', async () => { if (!(await confirmBox('Delete this backup from all volumes?'))) return; const r = await deleteWithCascade([id]); if (r) { toast('Deletion queued'); go('#/backups'); } }, 'danger') : null),
    sn.error ? h('div', { class: 'alert error' }, sn.error) : null,
    sn.chain_error ? h('div', { class: 'alert error' }, sn.chain_error) : null,
    sn.chain?.length ? card('Restore chain', h('div', { class: 'stack', style: { gap: '8px' } },
      h('div', { class: 'chain' }, sn.chain.map((c, i) => [i ? h('span', { class: 'arrow' }, '→') : null,
        h('a', { class: 'link' + (c.id === sn.id ? ' current' : ''), href: '#/backups/' + c.id }, typeBadge(c.backup_type), ' ', new Date(c.created_at).toLocaleString(), ' · ', bytes(c.size), c.file_missing ? ' ⚠' : '')])),
      h('div', { class: 'help' }, `Restoring this point downloads ${sn.chain.length} artifact(s), ${bytes(sn.restore_size)} in total.`))) : null,
    h('div', { class: 'grid-2' },
      card('Details', h('dl', { class: 'kv' },
        h('dt', 'Status'), h('dd', badge(sn.status), sn.locked ? ' 🔒 locked' : ''),
        h('dt', 'Type / method'), h('dd', typeBadge(sn.backup_type), ' ', sn.method || ''),
        h('dt', 'Engine'), h('dd', typeLabel(sn.db_type)),
        h('dt', 'Created'), h('dd', dt(sn.created_at)), h('dt', 'Duration'), h('dd', dur(sn.duration_ms)),
        h('dt', 'Stored size'), h('dd', bytes(sn.size)), h('dt', 'Dump size'), h('dd', bytes(sn.raw_size)),
        stats && sn.method === 'delta' ? [h('dt', 'Delta'), h('dd', `${stats.storedChunks} of ${stats.chunks} chunks stored (${bytes(stats.storedBytes)})`)] : null,
        h('dt', 'Compression'), h('dd', sn.compression, sn.encrypted ? ' + AES-256-GCM' : ''),
        h('dt', 'SHA-256'), h('dd', h('code', sn.checksum || '–')),
        h('dt', 'File'), h('dd', h('code', sn.filename || '–')),
        h('dt', 'Trigger'), h('dd', sn.trigger || '–'),
        h('dt', 'Job'), h('dd', sn.job_id ? h('a', { href: '#/jobs/' + sn.job_id }, 'View logs') : '–'))),
      h('div', { class: 'stack' },
        card('Copies', table([{ label: 'Volume', render: (c) => c.volume_name || 'deleted' }, { label: 'Status', render: (c) => badge(c.status) }, { label: 'Verified', render: (c) => ago(c.verified_at) }, { label: 'Path', render: (c) => h('code', { class: 'small' }, c.path) }], sn.copies, { empty: 'No copies.' })),
        card('Depends on this backup', sn.dependents.length ? h('div', { class: 'chain' }, sn.dependents.map((d) => h('a', { class: 'link', href: '#/backups/' + d.id }, typeBadge(d.backup_type), ' ', ago(d.created_at)))) : h('span', { class: 'muted' }, 'Nothing — safe to delete.')),
        sn.meta ? card('Engine metadata', h('pre', JSON.stringify(Object.fromEntries(Object.entries(sn.meta).filter(([k]) => k !== 'manifest')), null, 2))) : null)));
});

async function restoreModal(sn) {
  const servers = (await api.get('/api/v1/database-servers')).filter((x) => { const f = (t) => (t === 'mariadb' ? 'mysql' : t === 'valkey' ? 'redis' : t); return f(x.type) === f(sn.db_type); });
  const detail = await api.get('/api/v1/snapshots/' + sn.id);
  const tgt = select(servers.map((x) => [x.id, x.name + (x.id === sn.server_id ? ' (source)' : '')]), sn.server_id);
  const db = h('input', { value: sn.database_name });
  const drop = h('input', { type: 'checkbox', checked: true });
  const parallel = h('input', { type: 'checkbox' });
  const owner = h('input', { placeholder: 'optional role name' });
  const dataDir = h('input', { placeholder: '/restore/pgdata (empty dir on worker/agent)' });
  const fullInst = h('input', { type: 'checkbox' });
  const physical = sn.method === 'native' && sn.db_type === 'postgres' || sn.meta?.format === 'physical' || sn.meta?.format === 'pg-physical';
  const isPg = sn.db_type === 'postgres';
  const m = modal('Restore backup', h('div', { class: 'form' },
    h('div', { class: 'alert info' }, `${S.meta.backup_types[sn.backup_type].label} from ${new Date(sn.created_at).toLocaleString()} · chain of ${detail.chain.length} artifact(s), ${bytes(detail.restore_size)} to download`),
    h('div', { class: 'form-grid' }, field('Target server', tgt), field(sn.db_type === 'sqlite' ? 'Target file path' : 'Target database', db)),
    physical ? field('Target data directory', dataDir, 'Physical images are reconstructed into a directory; start a stopped server on it afterwards.') : null,
    h('label', { class: 'check' }, drop, 'Drop and recreate the target database first'),
    isPg && !physical ? h('label', { class: 'check' }, parallel, 'Parallel restore (pg_restore --jobs=4)') : null,
    isPg && !physical ? field('Transfer ownership to', owner) : null,
    sn.db_type === 'mongodb' && sn.backup_type === 'snapshot' ? h('label', { class: 'check' }, fullInst, 'Restore the whole instance with oplog replay') : null,
    h('div', { class: 'alert warn' }, 'The target database will be overwritten.')), {
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Start restore', async () => {
      if (!(await confirmBox(`Overwrite "${db.value}" on ${tgt.selectedOptions[0]?.textContent}?`, { ok: 'Restore' }))) return;
      const job = await api.post(`/api/v1/snapshots/${sn.id}/restore`, { target_server_id: tgt.value, target_database: db.value, options: { drop: drop.checked, parallel: parallel.checked, owner_user: owner.value || undefined, target_data_dir: dataDir.value || undefined, full_instance: fullInst.checked } });
      m.close(); toast('Restore queued', 'ok'); go('#/jobs/' + job.id);
    }, 'primary')],
  });
}

// ---------------------------------------------------------------- jobs
function jobsTable(rows) {
  return table([
    { label: 'Job', render: (j) => h('a', { href: '#/jobs/' + j.id }, j.title || j.kind) },
    { label: 'Status', render: (j) => badge(j.status) },
    { label: 'Started', render: (j) => h('span', { title: dt(j.created_at) }, ago(j.created_at)) },
    { label: 'Duration', render: (j) => (j.finished_at ? dur(Date.parse(j.finished_at) - Date.parse(j.started_at || j.created_at)) : '–') },
    { label: 'Error', render: (j) => (j.error ? h('span', { class: 'small', style: { color: 'var(--crit-text)' } }, j.error.slice(0, 120)) : '') },
  ], rows, { empty: 'No jobs yet.' });
}
route('/jobs', async (_p, q) => {
  const box = h('div', { class: 'card flush' });
  const load = async () => { const qs = new URLSearchParams(q); const r = await api.get('/api/v1/jobs?' + qs); box.replaceChildren(jobsTable(r.data)); };
  await load();
  const iv = setInterval(() => load().catch(() => {}), 3000); S.cleanup.push(() => clearInterval(iv));
  const setQ = (k, v) => { const n = new URLSearchParams(q); if (v) n.set(k, v); else n.delete(k); go('#/jobs?' + n); };
  return h('div', { class: 'stack' }, pageHead('Jobs', 'Backups, restores and maintenance — live'),
    h('div', { class: 'row' },
      select([['', 'All kinds'], ['backup', 'Backups'], ['restore', 'Restores'], ['delete_snapshots', 'Deletions'], ['verify_files', 'Verification'], ['retention', 'Retention']], q.kind, { style: { width: '160px' }, onchange: (e) => setQ('kind', e.target.value) }),
      select([['', 'Any status'], ...['queued', 'running', 'completed', 'failed', 'cancelled'].map((x) => [x, x])], q.status, { style: { width: '150px' }, onchange: (e) => setQ('status', e.target.value) })),
    box);
});
route('/jobs/:id', async ({ id }) => {
  const job = await api.get('/api/v1/jobs/' + id);
  const logs = h('div', { class: 'logs' });
  const statusBox = h('span', badge(job.status));
  const addLine = (l) => { const atBottom = logs.scrollHeight - logs.scrollTop - logs.clientHeight < 40; logs.append(h('div', { class: 'l ' + l.level }, h('span', { class: 't' }, new Date(l.created_at).toLocaleTimeString()), l.message)); if (atBottom) logs.scrollTop = logs.scrollHeight; };
  const es = new EventSource(`/api/v1/jobs/${id}/stream`);
  es.addEventListener('log', (e) => addLine(JSON.parse(e.data)));
  es.addEventListener('status', (e) => { const st = JSON.parse(e.data).status; statusBox.replaceChildren(badge(st)); if (['completed', 'failed', 'cancelled'].includes(st) && st !== job.status) { es.close(); setTimeout(refresh, 600); } });
  S.cleanup.push(() => es.close());
  const active = ['queued', 'running'].includes(job.status);
  return h('div', { class: 'stack' },
    pageHead(job.title || job.kind, h('span', statusBox, ' ', dt(job.created_at)),
      active ? act('Cancel', async () => { await api.post(`/api/v1/jobs/${id}/cancel`); toast('Cancellation requested'); }, 'danger') : null,
      job.kind === 'backup' && ['failed', 'cancelled'].includes(job.status) && can('run-backups') ? act('Retry', async () => { const nj = await api.post(`/api/v1/jobs/${id}/retry`); go('#/jobs/' + nj.id); }) : null,
      job.snapshot_id && job.kind === 'backup' && job.snapshot ? h('a', { class: 'btn', href: '#/backups/' + job.snapshot_id }, 'View backup') : null),
    job.error ? h('div', { class: 'alert error' }, job.error) : null,
    job.result && job.status === 'completed' && job.kind === 'backup' ? h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Stored'), h('div', { class: 'value' }, bytes(job.result.size))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Dump size'), h('div', { class: 'value' }, bytes(job.result.raw_size))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Duration'), h('div', { class: 'value' }, dur(job.result.duration_ms))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Method'), h('div', { class: 'value', style: { fontSize: '18px' } }, job.result.method))) : null,
    card('Log', logs));
});

// ---------------------------------------------------------------- scheduled restores
async function srForm(existing) {
  const servers = await api.get('/api/v1/database-servers');
  const x = existing || { options: { drop: true }, cron: '0 5 * * *', enabled: true };
  const name = h('input', { value: x.name || '' });
  const src = select(servers.map((v) => [v.id, `${v.name} (${typeLabel(v.type)})`]), x.source_server_id);
  const srcDb = h('input', { value: x.source_database || '' });
  const tgt = select(servers.map((v) => [v.id, `${v.name} (${typeLabel(v.type)})`]), x.target_server_id);
  const tgtDb = h('input', { value: x.target_database || '' });
  const cron = h('input', { value: x.cron, class: 'mono' });
  const drop = h('input', { type: 'checkbox', checked: x.options?.drop !== false });
  const enabled = h('input', { type: 'checkbox', checked: x.enabled });
  const m = modal(existing ? 'Edit scheduled restore' : 'New scheduled restore', h('div', { class: 'form' },
    h('div', { class: 'help' }, 'Replays the latest completed restore point (full, incremental chain, differential or snapshot) of the source onto the target — e.g. production → staging every night.'),
    field('Name', name), h('div', { class: 'form-grid' }, field('Source server', src), field('Source database', srcDb), field('Target server', tgt), field('Target database', tgtDb)),
    field('Cron', cron), h('label', { class: 'check' }, drop, 'Drop and recreate target'), h('label', { class: 'check' }, enabled, 'Enabled')), {
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => {
      const b = { name: name.value, source_server_id: src.value, source_database: srcDb.value, target_server_id: tgt.value, target_database: tgtDb.value, cron: cron.value, options: { drop: drop.checked }, enabled: enabled.checked };
      if (existing) await api.patch('/api/v1/scheduled-restores/' + existing.id, b); else await api.post('/api/v1/scheduled-restores', b);
      m.close(); refresh();
    }, 'primary')],
  });
}
route('/scheduled-restores', async () => {
  const [list, servers] = await Promise.all([api.get('/api/v1/scheduled-restores'), api.get('/api/v1/database-servers')]);
  const n = Object.fromEntries(servers.map((x) => [x.id, x.name]));
  return h('div', { class: 'stack' }, pageHead('Scheduled restores', 'Keep staging/test databases refreshed from backups', can('operate-restores') ? h('button', { class: 'primary', onclick: () => srForm() }, icon('plus'), 'New') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'Name', render: (r) => h('b', r.name) }, { label: 'From', render: (r) => `${n[r.source_server_id]} / ${short(r.source_database)}` },
      { label: 'To', render: (r) => `${n[r.target_server_id]} / ${short(r.target_database)}` }, { label: 'Cron', render: (r) => h('code', r.cron) },
      { label: 'Next', render: (r) => (r.enabled ? ago(r.next) : badge('queued', 'disabled')) }, { label: 'Last run', render: (r) => ago(r.last_run_at) },
      { label: '', class: 'right', render: (r) => can('operate-restores') ? h('div', { class: 'actions' },
        act('Run now', async () => { const j = await api.post(`/api/v1/scheduled-restores/${r.id}/run`); go('#/jobs/' + j.id); }, 'sm'),
        h('button', { class: 'sm', onclick: () => srForm(r) }, 'Edit'),
        act('Delete', async () => { if (await confirmBox('Delete this scheduled restore?')) { await api.del('/api/v1/scheduled-restores/' + r.id); refresh(); } }, 'sm danger')) : null },
    ], list, { empty: 'No scheduled restores.' })));
});

// ---------------------------------------------------------------- volumes
function volumeForm(existing) {
  const typeSel = select(Object.entries(S.meta.volume_types).map(([k, v]) => [k, v.label]), existing?.type || 'local', { disabled: !!existing });
  const name = h('input', { value: existing?.name || '' });
  const limit = h('input', { type: 'number', value: existing?.storage_limit ? Math.round(existing.storage_limit / 1073741824) : '', placeholder: 'unlimited' });
  const holder = h('div'); let form; const result = h('div');
  const draw = () => { form = schemaFields(S.meta.volume_types[typeSel.value].fields, existing?.config || {}, existing?.secrets_set || {}); holder.replaceChildren(form.el); };
  typeSel.onchange = draw; draw();
  const body = () => ({ id: existing?.id, type: typeSel.value, name: name.value, storage_limit: limit.value ? Number(limit.value) * 1073741824 : null, ...form.collect() });
  const m = modal(existing ? 'Edit volume' : 'Add storage volume', h('div', { class: 'form' },
    h('div', { class: 'form-grid' }, field('Type', typeSel), field('Name', name), field('Storage limit (GB)', limit)), holder,
    existing?.usage?.n ? h('div', { class: 'help' }, 'This volume holds backups: location fields are locked.') : null, result), {
    wide: true,
    left: [act('Test connection', async () => { const r = await api.post('/api/v1/volumes/test', body()); result.replaceChildren(h('div', { class: 'alert ' + (r.ok ? 'info' : 'error') }, r.ok ? '✓ ' + r.message : r.error)); })],
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => { if (existing) await api.patch('/api/v1/volumes/' + existing.id, body()); else await api.post('/api/v1/volumes', body()); m.close(); refresh(); }, 'primary')],
  });
}
route('/volumes', async () => {
  const list = await api.get('/api/v1/volumes');
  const desc = (v) => ({ local: v.config.path, s3: `s3://${v.config.bucket}/${v.config.prefix || ''}`, sftp: `sftp://${v.config.host}${v.config.root || ''}`, ftp: `ftp://${v.config.host}${v.config.root || ''}`, azure: `${v.config.account_name}/${v.config.container}`, gdrive: `Drive folder ${v.config.folder_id || 'root'}`, smb: `//${v.config.host}/${v.config.share}` })[v.type];
  return h('div', { class: 'stack' }, pageHead('Storage volumes', 'Local disk, S3-compatible, SFTP, FTP/FTPS, Azure Blob, Google Drive, SMB', can('manage-volumes') ? h('button', { class: 'primary', onclick: () => volumeForm() }, icon('plus'), 'Add volume') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'Name', render: (v) => h('b', v.name) }, { label: 'Type', render: (v) => S.meta.volume_types[v.type]?.label },
      { label: 'Location', render: (v) => h('code', { class: 'small' }, desc(v)) },
      { label: 'Usage', render: (v) => h('div', { class: 'row' }, `${v.usage.n} files · ${bytes(v.usage.bytes)}`, v.storage_limit ? h('div', { class: 'meter', title: `${Math.round((v.usage.bytes / v.storage_limit) * 100)}% of ${bytes(v.storage_limit)}` }, h('span', { style: { width: Math.min(100, (v.usage.bytes / v.storage_limit) * 100) + '%' } })) : null) },
      { label: '', class: 'right', render: (v) => h('div', { class: 'actions' },
        act('Test', async () => { const r = await api.post(`/api/v1/volumes/${v.id}/test`); r.ok ? toast('✓ ' + r.message, 'ok') : toast(r.error, 'error'); }, 'sm'),
        can('manage-volumes') ? h('button', { class: 'sm', onclick: () => volumeForm(v) }, 'Edit') : null,
        can('manage-volumes') ? act('Delete', async () => { if (await confirmBox(`Delete volume "${v.name}"?`)) { await api.del('/api/v1/volumes/' + v.id); refresh(); } }, 'sm danger') : null) },
    ], list, { empty: 'No volumes yet. Add one to store backups.' })));
});

// ---------------------------------------------------------------- ssh
function sshForm(existing) {
  const x = existing || { port: 22, auth_type: 'key' };
  const f = { name: h('input', { value: x.name || '' }), host: h('input', { value: x.host || '' }), port: h('input', { type: 'number', value: x.port }), username: h('input', { value: x.username || '' }) };
  const auth = select([['key', 'Private key'], ['password', 'Password']], x.auth_type);
  const pw = h('input', { type: 'password', placeholder: existing?.has_password ? '•••••• (unchanged)' : '' });
  const key = h('textarea', { rows: 5, placeholder: existing?.has_private_key ? '•••••• (unchanged)' : '-----BEGIN OPENSSH PRIVATE KEY-----' });
  const pass = h('input', { type: 'password', placeholder: 'Key passphrase (optional)' });
  const gen = h('input', { type: 'checkbox' });
  const comp = h('input', { type: 'checkbox', checked: x.compression });
  const keyBox = h('div', { class: 'form' }, h('label', { class: 'check' }, gen, 'Generate a new ed25519 key pair (public key shown once)'), field('Private key', key), field('Passphrase', pass));
  const pwBox = field('Password', pw);
  const sw = () => { keyBox.style.display = auth.value === 'key' ? '' : 'none'; pwBox.style.display = auth.value === 'password' ? '' : 'none'; };
  auth.onchange = sw; sw();
  const m = modal(existing ? 'Edit SSH config' : 'New SSH config', h('div', { class: 'form' },
    h('div', { class: 'form-grid' }, field('Name', f.name), field('SSH host', f.host), field('Port', f.port), field('Username', f.username), field('Authentication', auth)), keyBox, pwBox,
    h('label', { class: 'check' }, comp, 'Enable compression (-C)')), {
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => {
      const b = { name: f.name.value, host: f.host.value, port: Number(f.port.value), username: f.username.value, auth_type: auth.value, password: pw.value || undefined, private_key: key.value || undefined, key_passphrase: undefined, passphrase: pass.value || undefined, generate_key: gen.checked, compression: comp.checked };
      const r = existing ? await api.patch('/api/v1/database-server-ssh-configs/' + existing.id, b) : await api.post('/api/v1/database-server-ssh-configs', b);
      m.close();
      if (r.public_key && gen.checked) modal('Public key — copy it now', h('div', { class: 'form' }, h('p', 'Add this line to ~/.ssh/authorized_keys on ', h('b', r.host), '. It will not be shown again.'), h('div', { class: 'secret-box' }, r.public_key), h('div', { class: 'help' }, r.fingerprint)), { actions: [h('button', { class: 'primary', onclick: () => { navigator.clipboard?.writeText(r.public_key); toast('Copied'); } }, 'Copy')] });
      refresh();
    }, 'primary')],
  });
}
route('/ssh', async () => {
  const list = await api.get('/api/v1/database-server-ssh-configs');
  return h('div', { class: 'stack' }, pageHead('SSH tunnels', 'Reusable bastion/jump host configurations', can('manage-database-servers') ? h('button', { class: 'primary', onclick: () => sshForm() }, icon('plus'), 'New SSH config') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'Name', render: (x) => h('b', x.name) }, { label: 'Endpoint', render: (x) => h('code', `${x.username}@${x.host}:${x.port}`) },
      { label: 'Auth', render: (x) => x.auth_type }, { label: 'Servers', key: 'servers' },
      { label: '', class: 'right', render: (x) => h('div', { class: 'actions' },
        act('Test', async () => { const r = await api.post(`/api/v1/database-server-ssh-configs/${x.id}/test`); r.ok ? toast('✓ SSH OK', 'ok') : toast(r.error, 'error'); }, 'sm'),
        can('manage-database-servers') ? h('button', { class: 'sm', onclick: () => sshForm(x) }, 'Edit') : null,
        can('manage-database-servers') ? act('Delete', async () => { if (await confirmBox('Delete this SSH config?')) { await api.del('/api/v1/database-server-ssh-configs/' + x.id); refresh(); } }, 'sm danger') : null) },
    ], list, { empty: 'No SSH configs.' })));
});

// ---------------------------------------------------------------- agents
function showAgentToken(name, token) {
  const url = location.origin;
  const cmd = `docker run -d --name vaultbase-agent --restart unless-stopped \\\n  -e VAULTBASE_URL=${url} \\\n  -e VAULTBASE_AGENT_TOKEN=${token} \\\n  vaultbase:latest agent`;
  modal(`Agent "${name}" token`, h('div', { class: 'form' }, h('div', { class: 'alert warn' }, 'Copy the token now: it is shown only once.'), h('div', { class: 'secret-box' }, token),
    h('h3', 'Run the agent'), h('pre', cmd), h('div', { class: 'help' }, 'The agent only makes outbound HTTPS requests. Servers assigned to it must store backups on remote volumes (not Local).')),
  { actions: [h('button', { class: 'primary', onclick: () => { navigator.clipboard?.writeText(token); toast('Copied'); } }, 'Copy token')] });
}
route('/agents', async () => {
  const list = await api.get('/api/v1/agents');
  return h('div', { class: 'stack' }, pageHead('Agents', 'Run backups next to databases in private networks', can('manage-agents') ? h('button', { class: 'primary', onclick: () => {
    const name = h('input'); const m = modal('New agent', field('Name', name), { actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Create', async () => { const a = await api.post('/api/v1/agents', { name: name.value }); m.close(); showAgentToken(a.name, a.token); refresh(); }, 'primary')] });
  } }, icon('plus'), 'New agent') : null),
  h('div', { class: 'card flush' }, table([
    { label: 'Name', render: (a) => h('b', a.name) }, { label: 'Status', render: (a) => badge(a.online ? 'online' : 'offline') },
    { label: 'Host / version', render: (a) => `${a.hostname || '–'} · ${a.version || '–'}` }, { label: 'Last seen', render: (a) => ago(a.last_seen_at) }, { label: 'Servers', key: 'servers' },
    { label: '', class: 'right', render: (a) => can('manage-agents') ? h('div', { class: 'actions' },
      act('Rotate token', async () => { if (await confirmBox('Issue a new token? The current one stops working.', { danger: false })) { const r = await api.post(`/api/v1/agents/${a.id}/rotate-token`); showAgentToken(a.name, r.token); } }, 'sm'),
      act('Delete', async () => { if (await confirmBox(`Delete agent "${a.name}"? Its servers fall back to the Vaultbase worker.`)) { await api.del('/api/v1/agents/' + a.id); refresh(); } }, 'sm danger')) : null },
  ], list, { empty: 'No agents. Agents are optional.' })));
});

// ---------------------------------------------------------------- notifications
function channelForm(existing) {
  const typeSel = select(Object.entries(S.meta.notify_types).map(([k, v]) => [k, v.label]), existing?.type || 'slack', { disabled: !!existing });
  const name = h('input', { value: existing?.name || '' });
  const holder = h('div'); let form;
  const draw = () => { form = schemaFields(S.meta.notify_types[typeSel.value].fields, existing?.config || {}, existing?.secrets_set || {}); holder.replaceChildren(form.el); };
  typeSel.onchange = draw; draw();
  const evs = existing?.events || ['backup_failed', 'restore_failed', 'files_missing'];
  const evChecks = Object.entries(S.meta.notify_events).map(([k, v]) => [k, h('input', { type: 'checkbox', checked: evs.includes(k) }), v]);
  const enabled = h('input', { type: 'checkbox', checked: existing?.enabled ?? true });
  const m = modal(existing ? 'Edit channel' : 'New notification channel', h('div', { class: 'form' },
    h('div', { class: 'form-grid' }, field('Type', typeSel), field('Name', name)), holder,
    field('Events', h('div', { class: 'checks' }, evChecks.map(([, c, l]) => h('label', { class: 'check' }, c, l)))), h('label', { class: 'check' }, enabled, 'Enabled')), {
    actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => {
      const b = { type: typeSel.value, name: name.value || undefined, events: evChecks.filter(([, c]) => c.checked).map(([k]) => k), enabled: enabled.checked, ...form.collect() };
      if (existing) await api.patch('/api/v1/notification-channels/' + existing.id, b); else await api.post('/api/v1/notification-channels', b);
      m.close(); refresh();
    }, 'primary')],
  });
}
route('/notifications', async () => {
  const list = await api.get('/api/v1/notification-channels');
  return h('div', { class: 'stack' }, pageHead('Notifications', 'Email, Slack, Discord, Telegram, Pushover, Gotify, PushPlus, ntfy, Teams, webhooks', can('manage-notifications') ? h('button', { class: 'primary', onclick: () => channelForm() }, icon('plus'), 'New channel') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'Name', render: (c) => h('b', c.name) }, { label: 'Type', render: (c) => S.meta.notify_types[c.type]?.label },
      { label: 'Events', render: (c) => h('div', { class: 'row' }, (c.events || []).map((e) => h('span', { class: 'badge' }, S.meta.notify_events[e]))) },
      { label: 'Status', render: (c) => badge(c.enabled ? 'ok' : 'queued', c.enabled ? 'enabled' : 'disabled') },
      { label: '', class: 'right', render: (c) => can('manage-notifications') ? h('div', { class: 'actions' },
        act('Send test', async () => { const r = await api.post(`/api/v1/notification-channels/${c.id}/test`); r.ok ? toast('Test sent', 'ok') : toast(r.error, 'error'); }, 'sm'),
        h('button', { class: 'sm', onclick: () => channelForm(c) }, 'Edit'),
        act('Delete', async () => { if (await confirmBox('Delete this channel?')) { await api.del('/api/v1/notification-channels/' + c.id); refresh(); } }, 'sm danger')) : null },
    ], list, { empty: 'No channels: failures will only show in the UI.' })));
});

// ---------------------------------------------------------------- settings
route('/settings', async () => {
  const st = await api.get('/api/v1/settings');
  const ro = !can('manage-backup-settings');
  const ta = (v, ph) => h('textarea', { rows: 5, placeholder: ph, disabled: ro }, v || '');
  const pre = ta(st.pre_backup_hook, '#!/bin/sh\n# runs before each backup'), post = ta(st.post_backup_hook, '#!/bin/sh\necho "$BACKUP_DATABASE_NAME $BACKUP_TYPE $BACKUP_FILENAME"'), postR = ta(st.post_restore_hook, '#!/bin/sh\n# e.g. anonymise staging data');
  const comp = select(S.meta.compressions.map((c) => [c, c]), st.default_compression, { disabled: ro });
  const succ = h('input', { type: 'checkbox', checked: st.notify_on_success, disabled: ro });
  const failedDays = h('input', { type: 'number', value: st.failed_snapshot_retention_days, disabled: ro });
  const tools = Object.entries(S.meta.tools);
  return h('div', { class: 'stack' }, pageHead('Backup settings', 'Organization-wide defaults and hook scripts',
    can('run-backups') ? act('Verify files now', async () => { const j = await api.post('/api/v1/verify-files'); go('#/jobs/' + j.id); }) : null,
    can('delete-snapshots') ? act('Apply retention now', async () => { const j = await api.post('/api/v1/retention/run'); go('#/jobs/' + j.id); }) : null),
  card('Defaults', h('div', { class: 'form' }, h('div', { class: 'form-grid' }, field('Default compression for new plans', comp), field('Purge failed backup records after (days)', failedDays)),
    h('label', { class: 'check' }, succ, 'Also send backup_succeeded / restore_succeeded events'))),
  card('Hook scripts', h('div', { class: 'form' },
    h('div', { class: 'help' }, 'Shell scripts run by the worker (or agent). A non-zero exit is logged as a warning. Variables: BACKUP_SERVER_ID, BACKUP_SERVER_NAME, BACKUP_DATABASE_NAME, BACKUP_DATABASE_TYPE, BACKUP_TYPE, BACKUP_STRATEGY, BACKUP_FILENAME, BACKUP_FILE_SIZE, BACKUP_CHECKSUM, BACKUP_VOLUME_NAME, RESTORE_SERVER_NAME, RESTORE_DATABASE_NAME, RESTORE_SOURCE_DATABASE, RESTORE_BACKUP_TYPE.'),
    field('Before each backup', pre), field('After each successful backup', post), field('After each successful restore', postR),
    ro ? null : h('div', act('Save settings', async () => { await api.put('/api/v1/settings', { pre_backup_hook: pre.value, post_backup_hook: post.value, post_restore_hook: postR.value, default_compression: comp.value, notify_on_success: succ.checked, failed_snapshot_retention_days: Number(failedDays.value) }); toast('Saved', 'ok'); }, 'primary')))),
  card('Client tools on this worker', h('div', { class: 'checks' }, tools.map(([t, ok]) => h('span', { class: 'badge ' + (ok ? 'ok' : 'queued') }, ok ? '✓ ' : '✕ ', t))), h('span', { class: 'help' }, 'The Docker image bundles all of them')));
});

// ---------------------------------------------------------------- users & roles & orgs
route('/users', async () => {
  const [users, roles] = await Promise.all([api.get('/api/v1/users'), api.get('/api/v1/roles')]);
  const manage = can('manage-users');
  const addUser = () => {
    const email = h('input', { type: 'email' }), name = h('input'), pw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: S.auth.mail_configured ? 'leave empty to email an invitation' : '' });
    const role = select(roles.map((r) => [r.id, r.name]), roles.find((r) => r.name === 'member')?.id);
    const sup = h('input', { type: 'checkbox' });
    const m = modal('Add user', h('div', { class: 'form' }, h('div', { class: 'form-grid' }, field('Email', email), field('Name', name), field('Password', pw), field('Role', role)),
      isSuper() ? h('label', { class: 'check' }, sup, 'Super admin (all organizations)') : null), {
      actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Add', async () => { const r = await api.post('/api/v1/users', { email: email.value, name: name.value, password: pw.value || undefined, role_id: role.value, is_super_admin: sup.checked }); m.close(); toast(r.invited ? 'Invitation sent' : 'User added', 'ok'); refresh(); }, 'primary')],
    });
  };
  return h('div', { class: 'stack' }, pageHead('Users', `Members of ${S.auth.org?.name}`, manage ? h('button', { class: 'primary', onclick: addUser }, icon('plus'), 'Add user') : null),
    h('div', { class: 'card flush' }, table([
      { label: 'User', render: (u) => h('div', h('b', u.name), h('div', { class: 'muted small' }, u.email)) },
      { label: 'Role', render: (u) => manage && u.id !== S.auth.user.id ? select(roles.map((r) => [r.id, r.name]), u.role_id, { style: { width: '140px' }, onchange: async (e) => { try { await api.patch('/api/v1/users/' + u.id, { role_id: e.target.value }); toast('Role updated', 'ok'); } catch (x) { fail(x); } } }) : u.role },
      { label: 'Flags', render: (u) => [u.is_super_admin ? h('span', { class: 'badge running' }, 'super admin') : null, u.totp_enabled ? h('span', { class: 'badge ok' }, '2FA') : null] },
      { label: 'Last login', render: (u) => ago(u.last_login_at) },
      { label: '', class: 'right', render: (u) => manage && u.id !== S.auth.user.id ? h('div', { class: 'actions' },
        isSuper() ? act(u.is_super_admin ? 'Revoke super admin' : 'Make super admin', async () => { await api.patch('/api/v1/users/' + u.id, { is_super_admin: !u.is_super_admin }); refresh(); }, 'sm') : null,
        isSuper() && u.totp_enabled ? act('Reset 2FA', async () => { await api.patch('/api/v1/users/' + u.id, { reset_2fa: true }); refresh(); }, 'sm') : null,
        act('Remove', async () => { if (await confirmBox(`Remove ${u.email} from this organization?`)) { await api.del('/api/v1/users/' + u.id); refresh(); } }, 'sm danger')) : null },
    ], users)));
});

route('/roles', async () => {
  const roles = await api.get('/api/v1/roles');
  const abilities = S.meta.abilities;
  const editRole = (r) => {
    const name = h('input', { value: r?.name || '' });
    const checks = abilities.map((a) => [a, h('input', { type: 'checkbox', checked: r?.abilities?.includes(a) })]);
    const m = modal(r ? 'Edit role' : 'New role', h('div', { class: 'form' }, field('Name', name), field('Abilities', h('div', { class: 'checks' }, checks.map(([a, c]) => h('label', { class: 'check' }, c, a))))), {
      actions: [h('button', { onclick: () => m.close() }, 'Cancel'), act('Save', async () => { const b = { name: name.value, abilities: checks.filter(([, c]) => c.checked).map(([a]) => a) }; if (r) await api.patch('/api/v1/roles/' + r.id, b); else await api.post('/api/v1/roles', b); m.close(); refresh(); }, 'primary')],
    });
  };
  return h('div', { class: 'stack' }, pageHead('Roles', 'Viewing never needs an ability; actions do. Super admins bypass all checks.', isSuper() ? h('button', { class: 'primary', onclick: () => editRole() }, icon('plus'), 'New role') : null),
    h('div', { class: 'card flush' }, h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', h('tr', h('th', 'Ability'), roles.map((r) => h('th', { class: 'right' }, r.name, r.is_system ? '' : ' ✎')))),
      h('tbody', abilities.map((a) => h('tr', h('td', h('code', a)), roles.map((r) => h('td', { class: 'right' }, r.abilities.includes(a) ? '✓' : h('span', { class: 'muted' }, '–'))))),
        isSuper() ? h('tr', h('td', ''), roles.map((r) => h('td', { class: 'right' }, r.is_system ? h('span', { class: 'muted small' }, `${r.users} users`) : h('div', { class: 'actions' }, h('button', { class: 'sm', onclick: () => editRole(r) }, 'Edit'), act('Delete', async () => { await api.del('/api/v1/roles/' + r.id); refresh(); }, 'sm danger'))))) : null)))));
});

route('/organizations', async () => {
  const orgs = await api.get('/api/v1/organizations');
  return h('div', { class: 'stack' }, pageHead('Organizations', 'Isolated tenants: servers, volumes, agents and backups belong to one organization',
    h('button', { class: 'primary', onclick: () => { const n = h('input'); const m = modal('New organization', field('Name', n), { actions: [act('Create', async () => { await api.post('/api/v1/organizations', { name: n.value }); m.close(); S.auth = null; document.getElementById('app').replaceChildren(); render(); }, 'primary')] }); } }, icon('plus'), 'New organization')),
  h('div', { class: 'card flush' }, table([
    { label: 'Name', render: (o) => h('b', o.name) }, { label: 'ID', render: (o) => h('code', { class: 'small' }, o.id) }, { label: 'Members', key: 'members' }, { label: 'Servers', key: 'servers' },
    { label: '', class: 'right', render: (o) => h('div', { class: 'actions' },
      act('Rename', async () => { const n = prompt('New name', o.name); if (n) { await api.patch('/api/v1/organizations/' + o.id, { name: n }); refresh(); } }, 'sm'),
      act('Delete', async () => { if (await confirmBox(`Delete organization "${o.name}" with all its servers, plans and volumes?`)) { await api.del('/api/v1/organizations/' + o.id); refresh(); } }, 'sm danger')) },
  ], orgs)));
});

route('/audit', async () => {
  const rows = await api.get('/api/v1/audit');
  return h('div', { class: 'stack' }, pageHead('Audit log', 'Who did what'), h('div', { class: 'card flush' }, table([
    { label: 'When', render: (r) => h('span', { title: dt(r.created_at) }, ago(r.created_at)) }, { label: 'User', render: (r) => r.email || '–' },
    { label: 'Action', render: (r) => h('code', r.action) }, { label: 'Target', render: (r) => h('code', { class: 'small' }, r.target || '') },
    { label: 'Details', render: (r) => h('span', { class: 'small muted' }, r.details || '') }, { label: 'IP', render: (r) => r.ip },
  ], rows)));
});

// ---------------------------------------------------------------- profile
route('/profile', async () => {
  const [me, tokens, sessions] = await Promise.all([api.get('/api/v1/profile'), api.get('/api/v1/tokens'), api.get('/api/v1/profile/sessions')]);
  const name = h('input', { value: me.name || '' }), email = h('input', { value: me.email }), cur = h('input', { type: 'password', placeholder: 'current password (to change email)' });
  const p1 = h('input', { type: 'password', autocomplete: 'current-password' }), p2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const tfa = h('div', { class: 'form' });
  const drawTfa = () => {
    if (me.totp_enabled) {
      const pw = h('input', { type: 'password', placeholder: 'password' });
      tfa.replaceChildren(h('div', { class: 'row' }, badge('ok', 'Enabled')), h('div', { class: 'row' }, pw, act('Disable 2FA', async () => { await api.post('/api/v1/profile/2fa/disable', { password: pw.value }); me.totp_enabled = false; drawTfa(); toast('2FA disabled'); }, 'danger')));
    } else {
      tfa.replaceChildren(h('p', { class: 'muted' }, 'Protect your account with a TOTP authenticator app.'), h('div', act('Set up two-factor', async () => {
        const r = await api.post('/api/v1/profile/2fa/setup');
        const code = h('input', { inputmode: 'numeric', placeholder: '123456', style: { width: '140px' } });
        tfa.replaceChildren(h('p', 'Add this secret to your authenticator app (or open the link on your phone), then enter the 6-digit code.'), h('div', { class: 'secret-box' }, r.secret), h('a', { href: r.otpauth_url, class: 'small' }, r.otpauth_url),
          h('div', { class: 'row' }, code, act('Enable', async () => {
            const res = await api.post('/api/v1/profile/2fa/enable', { code: code.value }); me.totp_enabled = true;
            modal('Recovery codes', h('div', { class: 'form' }, h('div', { class: 'alert warn' }, 'Store these codes safely. Each can be used once if you lose your device.'), h('pre', res.recovery_codes.join('\n'))), { actions: [h('button', { class: 'primary', onclick: () => navigator.clipboard?.writeText(res.recovery_codes.join('\n')) }, 'Copy')] });
            drawTfa();
          }, 'primary')));
      }, 'primary')));
    }
  };
  drawTfa();
  const tokName = h('input', { placeholder: 'Token name (e.g. CI pipeline)' }); const tokDays = h('input', { type: 'number', placeholder: 'expires in days (optional)' });
  return h('div', { class: 'stack' }, pageHead('Your profile', me.email),
    h('div', { class: 'grid-2' },
      card('Profile', h('div', { class: 'form' }, field('Name', name), field('Email', email), field('Current password', cur), h('div', act('Save', async () => { await api.patch('/api/v1/profile', { name: name.value, email: email.value, current_password: cur.value }); S.auth = null; toast('Saved', 'ok'); }, 'primary')))),
      card('Password', h('div', { class: 'form' }, me.has_password ? field('Current password', p1) : h('p', { class: 'muted' }, 'You sign in with SSO; you can also set a password.'), field('New password', p2),
        h('div', act('Change password', async () => { await api.post('/api/v1/profile/password', { current_password: p1.value, password: p2.value }); p1.value = p2.value = ''; toast('Password changed', 'ok'); }, 'primary'))))),
    card('Two-factor authentication', tfa),
    card('API tokens', h('div', { class: 'stack' },
      h('div', { class: 'help' }, 'Use with Authorization: Bearer <token> on /api/v1 and the MCP endpoint (', location.origin, '/mcp). Tokens act as you in the current organization.'),
      h('div', { class: 'row' }, tokName, tokDays, act('Create token', async () => { const t = await api.post('/api/v1/tokens', { name: tokName.value, expires_days: tokDays.value || undefined }); modal('New API token', h('div', { class: 'form' }, h('div', { class: 'alert warn' }, 'Copy it now: it will not be shown again.'), h('div', { class: 'secret-box' }, t.token)), { actions: [h('button', { class: 'primary', onclick: () => { navigator.clipboard?.writeText(t.token); toast('Copied'); } }, 'Copy')] }); refresh(); }, 'primary')),
      table([{ label: 'Name', key: 'name' }, { label: 'Created', render: (t) => ago(t.created_at) }, { label: 'Last used', render: (t) => ago(t.last_used_at) }, { label: 'Expires', render: (t) => (t.expires_at ? dt(t.expires_at) : 'never') },
        { label: '', class: 'right', render: (t) => act('Revoke', async () => { await api.del('/api/v1/tokens/' + t.id); refresh(); }, 'sm danger') }], tokens, { empty: 'No tokens.' }))),
    card('Active sessions', table([{ label: 'Device', render: (x) => h('span', { class: 'small' }, x.user_agent || '–', x.current ? h('span', { class: 'badge ok', style: { marginLeft: '6px' } }, 'this device') : null) }, { label: 'IP', key: 'ip' }, { label: 'Signed in', render: (x) => ago(x.created_at) }], sessions)));
});

// ---------------------------------------------------------------- data browser
route('/browser', async (_p, q) => {
  const servers = (await api.get('/api/v1/database-servers')).filter((x) => S.meta.db_types[x.type].browse);
  if (!servers.length) return h('div', { class: 'stack' }, pageHead('Data browser'), h('div', { class: 'card empty' }, 'Add a MySQL, MariaDB, PostgreSQL or SQLite server to browse its data.'));
  const srv = select(servers.map((x) => [x.id, x.name]), q.server || servers[0].id, { style: { width: '220px' } });
  const dbSel = h('select', { style: { width: '240px' } });
  const tables = h('div', { class: 'stack', style: { gap: '2px', maxHeight: '60vh', overflowY: 'auto' } });
  const sql = h('textarea', { rows: 5, placeholder: 'SELECT * FROM … LIMIT 100' });
  const write = h('input', { type: 'checkbox' });
  const out = h('div');
  const loadTables = async () => {
    tables.replaceChildren(h('span', { class: 'muted small' }, 'Loading…'));
    try { const t = await api.get(`/api/v1/database-servers/${srv.value}/tables?database=${encodeURIComponent(dbSel.value)}`); tables.replaceChildren(...t.map((name) => h('a', { href: 'javascript:void 0', class: 'small mono', onclick: () => { sql.value = `SELECT * FROM ${name.includes('.') ? name.split('.').map((p) => `"${p}"`).join('.') : name} LIMIT 100`; runQ(); } }, name))); }
    catch (e) { tables.replaceChildren(h('span', { class: 'alert error' }, e.message)); }
  };
  const loadDbs = async () => { const d = await api.get(`/api/v1/database-servers/${srv.value}/databases`).catch((e) => { fail(e); return []; }); dbSel.replaceChildren(...d.map((x) => h('option', { value: x }, short(x)))); if (d.length) loadTables(); };
  const runQ = async () => {
    out.replaceChildren(h('span', { class: 'muted' }, 'Running…'));
    try {
      const r = await api.post(`/api/v1/database-servers/${srv.value}/query`, { database: dbSel.value, sql: sql.value, allow_write: write.checked });
      out.replaceChildren(h('div', { class: 'muted small', style: { marginBottom: '6px' } }, `${r.rows.length} row(s) · ${r.ms} ms`), h('div', { class: 'card flush' }, table(r.columns.map((c, i) => ({ label: c, render: (row) => (row[i] === null ? h('span', { class: 'muted' }, 'NULL') : String(row[i]).slice(0, 300)) })), r.rows, { empty: 'Query returned no rows.' })));
    } catch (e) { out.replaceChildren(h('div', { class: 'alert error' }, e.message)); }
  };
  srv.onchange = loadDbs; dbSel.onchange = loadTables;
  sql.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runQ(); });
  loadDbs();
  return h('div', { class: 'stack' }, pageHead('Data browser', 'Read-only by default; every query is audited'),
    h('div', { class: 'row' }, srv, dbSel),
    h('div', { style: { display: 'grid', gridTemplateColumns: '220px 1fr', gap: '16px' } },
      card('Tables', tables),
      h('div', { class: 'stack' }, card(null, h('div', { class: 'form' }, sql, h('div', { class: 'row' }, h('button', { class: 'primary', onclick: runQ }, icon('play'), 'Run (Ctrl+Enter)'), h('label', { class: 'check' }, write, 'Allow writes')))), out)));
});

render();
