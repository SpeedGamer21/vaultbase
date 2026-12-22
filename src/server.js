import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { repo } from './db.js';
import { authenticate, requireAuth, seedRoles } from './auth.js';
import { redirect as oauthRedirect, callback as oauthCallback } from './oauth.js';
import { publicAuthRoutes, accountRoutes } from './api/account.js';
import { resourcesRoutes } from './api/resources.js';
import { backupRoutes } from './api/backups.js';
import { agentRoutes } from './api/agent.js';
import { mcpRoutes } from './api/mcp.js';
import { recoveryRoutes } from './api/recovery.js';
import { metricsScope, renderMetrics } from './api/metrics.js';
import { startQueue, stopQueue } from './jobs/queue.js';
import { reloadSchedules, stopSchedules } from './jobs/scheduler.js';
import { publicDir } from './assets.js';

seedRoles();

export function createApp() {
  const app = express();
  app.set('trust proxy', config.trustedProxies === '*' ? true : config.trustedProxies.split(',').map((s) => s.trim()));
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', (req, res) => res.json({ status: 'ok', version: config.version }));
  if (config.debug) app.get('/health/debug', (req, res) => res.json({ ip: req.ip, ips: req.ips, protocol: req.protocol, headers: req.headers, trust_proxy: app.get('trust proxy') }));

  app.use('/agent/v1', agentRoutes());
  app.get('/metrics', (req, res) => {
    const orgs = metricsScope(req.headers.authorization);
    if (!orgs) return res.status(401).type('text').send('Unauthorized: send "Authorization: Bearer <METRICS_TOKEN or API token>"\n');
    res.type('text/plain; version=0.0.4').send(renderMetrics(orgs));
  });

  app.use(authenticate);
  app.use('/api/auth', publicAuthRoutes());
  app.get('/oauth/:provider/redirect', oauthRedirect);
  app.get('/oauth/:provider/callback', oauthCallback);

  const docs = [];
  app.use('/api/v1', requireAuth);
  for (const r of [...accountRoutes(docs), ...resourcesRoutes(docs), ...backupRoutes(docs), ...recoveryRoutes(docs)]) app.use(r.vbPrefix, r);
  app.use('/mcp', requireAuth, mcpRoutes());

  app.get('/api/openapi.json', (req, res) => res.json(openapi(docs)));
  app.get('/docs/api', (req, res) => res.type('html').send(apiDocsPage()));

  const pub = publicDir();
  app.use(express.static(pub, { index: false, maxAge: 0 /* revalidate by ETag: an upgrade never runs a stale UI */ }));
  const indexHtml = fs.readFileSync(path.join(pub, 'index.html'), 'utf8').replace('<!--ANALYTICS-->', config.analyticsSnippet || '');
  app.get('/', (req, res) => res.type('html').send(indexHtml));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500 && status !== 502) console.error('[error]', req.method, req.path, err);
    if (res.headersSent) return res.end();
    res.status(status).json({ error: err.message || 'Server error' });
  });
  return app;
}

function openapi(docs) {
  const paths = {};
  for (const d of docs) {
    const p = d.path.replace(/\/$/, '').replace(/:(\w+)/g, '{$1}') || '/';
    paths[p] ||= {};
    paths[p][d.method] = {
      tags: [d.tag], summary: d.summary || '', ...(d.ability ? { description: `Requires ability \`${d.ability}\`` } : {}),
      parameters: [...p.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } })),
      ...(['post', 'put', 'patch'].includes(d.method) ? { requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } } : {}),
      responses: { 200: { description: 'OK' }, 401: { description: 'Unauthenticated' }, 403: { description: 'Forbidden' } },
    };
  }
  return {
    openapi: '3.1.0', info: { title: 'Vaultbase API', version: config.version, description: 'Authenticate with `Authorization: Bearer <API token>`. Rate limit: ' + (config.apiRateLimit || 'none') + ' req/min/token.' },
    servers: [{ url: config.appUrl }], components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }], paths,
  };
}

function apiDocsPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Vaultbase API</title><link rel="stylesheet" href="/styles.css"></head>
<body class="docs"><main class="docs-main"><h1>Vaultbase REST API</h1><p class="muted">Base URL <code>${config.appUrl}/api/v1</code> · <a href="/api/openapi.json">openapi.json</a> · MCP endpoint <code>POST ${config.appUrl}/mcp</code></p><div id="d">Loading…</div></main>
<script>fetch('/api/openapi.json').then(r=>r.json()).then(s=>{const g={};for(const[p,ms]of Object.entries(s.paths))for(const[m,o]of Object.entries(ms))(g[o.tags[0]]||=[]).push([m,p,o]);
document.getElementById('d').innerHTML=Object.entries(g).map(([t,es])=>'<h2>'+t+'</h2><table class="table">'+es.map(([m,p,o])=>'<tr><td><span class="badge m-'+m+'">'+m.toUpperCase()+'</span></td><td><code>'+p+'</code></td><td>'+o.summary.replace(/</g,'&lt;')+(o.description?'<br><small class="muted">'+o.description+'</small>':'')+'</td></tr>').join('')+'</table>').join('')})</script></body></html>`;
}

/** Start the HTTP server, and the queue worker and scheduler unless ENABLE_QUEUE_WORKER=false. */
export function startServer() {
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[vaultbase] ${config.version} listening on ${config.appUrl} (port ${config.port}), data in ${config.dataDir}`);
    if (!repo.count('users')) console.log('[vaultbase] No users yet: open the URL to create the first (super admin) account.');
  });
  if (config.enableWorker) { startQueue(); reloadSchedules(); }
  const shutdown = () => { console.log('[vaultbase] shutting down'); stopSchedules(); stopQueue(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  return server;
}

// `node src/server.js` (src/main.js and the executables call startServer themselves)
const self = import.meta.url ? fileURLToPath(import.meta.url) : null;
if (!globalThis.__VB_MAIN__ && self && process.argv[1] && path.resolve(process.argv[1]) === self) startServer();
