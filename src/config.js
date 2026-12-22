import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VERSION } from './version.js';

// Minimal .env loader (no dependency). Existing process.env values win.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
// VAULTBASE_ENV_FILE (set by the Linux and Windows installers) first, then ./.env
if (process.env.VAULTBASE_ENV_FILE) loadDotEnv(path.resolve(process.env.VAULTBASE_ENV_FILE));
loadDotEnv(path.resolve(process.cwd(), '.env'));

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const bool = (k, d) => {
  const v = env(k, undefined);
  if (v === undefined) return d;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};
const int = (k, d) => {
  const v = parseInt(env(k, ''), 10);
  return Number.isFinite(v) ? v : d;
};
const list = (k, d = []) => {
  const v = env(k, undefined);
  return v === undefined ? d : v.split(',').map((s) => s.trim()).filter(Boolean);
};

const dataDir = path.resolve(env('DATA_DIR', path.join(process.cwd(), 'data')));
fs.mkdirSync(dataDir, { recursive: true });

// APP_KEY encrypts every stored credential. Generate one on first boot if absent.
let appKey = env('APP_KEY', '');
if (!appKey) {
  const keyFile = path.join(dataDir, 'app.key');
  if (fs.existsSync(keyFile)) appKey = fs.readFileSync(keyFile, 'utf8').trim();
  else {
    appKey = 'base64:' + crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(keyFile, appKey, { mode: 0o600 });
    console.warn(`[vaultbase] APP_KEY not set: generated one in ${keyFile}. Back this file up: without it, credentials and encrypted backups cannot be decrypted.`);
  }
}

const port = int('PORT', 2226);

export const config = {
  env,
  version: VERSION,
  port,
  appUrl: env('APP_URL', `http://localhost:${port}`).replace(/\/$/, ''),
  appKey,
  previousKeys: list('APP_PREVIOUS_KEYS'),
  debug: bool('APP_DEBUG', false),
  tz: env('APP_DISPLAY_TIMEZONE', 'UTC'),
  dataDir,
  dbPath: path.resolve(env('DB_DATABASE', path.join(dataDir, 'vaultbase.sqlite'))),
  tmpDir: path.resolve(env('TMP_DIR', path.join(dataDir, 'tmp'))),
  workerConcurrency: int('WORKER_CONCURRENCY', 2),
  enableWorker: bool('ENABLE_QUEUE_WORKER', true),
  apiRateLimit: int('API_RATE_LIMIT', 300),
  trustedProxies: env('TRUSTED_PROXIES', 'loopback,linklocal,uniquelocal'),
  sessionTtlHours: int('SESSION_TTL_HOURS', 24 * 7),
  analyticsSnippet: env('ANALYTICS_SNIPPET', ''),
  tlsVerify: bool('TLS_VERIFY', true),
  metricsToken: env('METRICS_TOKEN', ''),
  backup: {
    encryptionKey: env('BACKUP_ENCRYPTION_KEY', appKey),
    verifyFiles: bool('BACKUP_VERIFY_FILES', true),
    verifyCron: env('BACKUP_VERIFY_FILES_CRON', '0 4 * * *'),
    uploadRetryDelays: list('UPLOAD_RETRY_DELAYS', ['30', '120', '300']).map(Number),
    agentStaleMinutes: int('AGENT_STALE_MINUTES', 10),
  },
  mail: {
    mailer: env('MAIL_MAILER', ''),
    url: env('MAIL_URL', ''),
    host: env('MAIL_HOST', ''),
    port: int('MAIL_PORT', 587),
    scheme: env('MAIL_SCHEME', 'smtp'),
    username: env('MAIL_USERNAME', ''),
    password: env('MAIL_PASSWORD', ''),
    fromAddress: env('MAIL_FROM_ADDRESS', 'vaultbase@localhost'),
    fromName: env('MAIL_FROM_NAME', 'Vaultbase'),
  },
  oauth: {
    onlyMode: bool('OAUTH_ONLY_MODE', false),
    autoCreateUsers: bool('OAUTH_AUTO_CREATE_USERS', true),
    defaultRole: env('OAUTH_DEFAULT_ROLE', 'member'),
    defaultOrganizationId: env('OAUTH_DEFAULT_ORGANIZATION_ID', ''),
    autoLinkByEmail: bool('OAUTH_AUTO_LINK_BY_EMAIL', true),
    providers: {
      google: {
        enabled: bool('OAUTH_GOOGLE_ENABLED', false),
        clientId: env('OAUTH_GOOGLE_CLIENT_ID', ''),
        clientSecret: env('OAUTH_GOOGLE_CLIENT_SECRET', ''),
        autoCreateUsers: bool('OAUTH_GOOGLE_AUTO_CREATE_USERS', false),
        label: 'Google',
      },
      github: {
        enabled: bool('OAUTH_GITHUB_ENABLED', false),
        clientId: env('OAUTH_GITHUB_CLIENT_ID', ''),
        clientSecret: env('OAUTH_GITHUB_CLIENT_SECRET', ''),
        autoCreateUsers: bool('OAUTH_GITHUB_AUTO_CREATE_USERS', false),
        label: 'GitHub',
      },
      gitlab: {
        enabled: bool('OAUTH_GITLAB_ENABLED', false),
        clientId: env('OAUTH_GITLAB_CLIENT_ID', ''),
        clientSecret: env('OAUTH_GITLAB_CLIENT_SECRET', ''),
        host: env('OAUTH_GITLAB_HOST', 'https://gitlab.com').replace(/\/$/, ''),
        autoCreateUsers: bool('OAUTH_GITLAB_AUTO_CREATE_USERS', env('OAUTH_GITLAB_HOST', '') ? bool('OAUTH_AUTO_CREATE_USERS', true) : false),
        label: 'GitLab',
      },
      oidc: {
        enabled: bool('OAUTH_OIDC_ENABLED', false),
        clientId: env('OAUTH_OIDC_CLIENT_ID', ''),
        clientSecret: env('OAUTH_OIDC_CLIENT_SECRET', ''),
        baseUrl: env('OAUTH_OIDC_BASE_URL', '').replace(/\/$/, ''),
        label: env('OAUTH_OIDC_LABEL', 'SSO'),
        scopes: ['openid', 'email', 'profile', ...list('OAUTH_OIDC_SCOPES')],
        roleClaim: env('OAUTH_OIDC_ROLE_CLAIM', 'groups'),
        roleMap: {
          admin: list('OAUTH_OIDC_ROLE_MAP_ADMIN'),
          member: list('OAUTH_OIDC_ROLE_MAP_MEMBER'),
          viewer: list('OAUTH_OIDC_ROLE_MAP_VIEWER'),
        },
        roleStrict: bool('OAUTH_OIDC_ROLE_STRICT', false),
        trustEmailWithoutVerified: bool('OAUTH_OIDC_TRUST_EMAIL_WITHOUT_VERIFIED_CLAIM', false),
        autoCreateUsers: bool('OAUTH_AUTO_CREATE_USERS', true),
      },
    },
  },
  agent: {
    url: env('VAULTBASE_URL', env('DATABASEMENT_URL', '')).replace(/\/$/, ''),
    token: env('VAULTBASE_AGENT_TOKEN', env('DATABASEMENT_AGENT_TOKEN', '')),
    pollSeconds: int('AGENT_POLL_SECONDS', 10),
  },
};

fs.mkdirSync(config.tmpDir, { recursive: true });
if (!config.tlsVerify) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
