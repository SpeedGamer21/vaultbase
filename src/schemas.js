// Shared metadata: drives backend validation and the generic forms in the UI.

export const ABILITIES = [
  'run-backups', 'download-snapshots', 'delete-snapshots', 'operate-restores', 'use-adminer',
  'manage-database-servers', 'manage-volumes', 'manage-agents', 'manage-backup-settings',
  'manage-notifications', 'manage-users',
];

export const SYSTEM_ROLES = {
  viewer: [],
  operator: ['run-backups', 'download-snapshots', 'operate-restores'],
  member: ['run-backups', 'download-snapshots', 'operate-restores', 'delete-snapshots', 'use-adminer', 'manage-database-servers', 'manage-volumes', 'manage-agents'],
  admin: [...ABILITIES],
};

export const BACKUP_TYPES = {
  full: { label: 'Full', help: 'Complete, self-contained copy of the database.' },
  incremental: { label: 'Incremental', help: 'Only what changed since the previous backup of any type in the chain. Smallest, restore needs the whole chain.' },
  differential: { label: 'Differential', help: 'Everything that changed since the last full backup. Restore needs the full + this differential.' },
  snapshot: { label: 'Snapshot', help: 'Point-in-time consistent image (physical/native where the engine supports it), kept outside the normal retention rotation.' },
};

export const STRATEGIES = {
  delta: { label: 'Delta (universal)', help: 'Content-defined chunking over the native dump: incremental/differential store only changed chunks. Works for every engine.' },
  native: { label: 'Native (engine log/page based)', help: 'Uses engine features: MySQL/MariaDB binary logs, PostgreSQL 17+ incremental base backups, MongoDB oplog, SQL Server DIFFERENTIAL/LOG backups.' },
};

export const COMPRESSIONS = { gzip: 'gzip', zstd: 'zstd', none: 'none' };

const f = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });

const net = (port, user) => [
  f('host', 'Host', 'text', { required: true, placeholder: 'db.example.com' }),
  f('port', 'Port', 'number', { default: port }),
  f('username', 'Username', 'text', { default: user }),
  f('password', 'Password', 'password', { secret: true }),
];

export const DB_TYPES = {
  mysql: {
    label: 'MySQL', defaultPort: 3306, fields: [...net(3306, 'root'),
      f('ssl', 'Use TLS', 'bool', { option: true }),
      f('datadir', 'Local data directory (physical snapshots)', 'text', { option: true, help: 'Only when the worker/agent runs on the DB host: enables xtrabackup physical snapshots.' })],
    native: ['incremental', 'differential'], nativeNote: 'Binary log replay (requires log_bin and REPLICATION CLIENT/SLAVE privileges).',
    snapshot: 'xtrabackup (physical, needs datadir) or instance-wide consistent dump with binlog coordinates.',
    restore: true, browse: true, excludeTables: true, includeTables: true, pitr: 'binlog', selective: 'tables', mask: true, check: 'sql',
  },
  mariadb: {
    label: 'MariaDB', defaultPort: 3306, fields: [...net(3306, 'root'),
      f('ssl', 'Use TLS', 'bool', { option: true }),
      f('datadir', 'Local data directory (physical snapshots)', 'text', { option: true, help: 'Enables mariadb-backup physical snapshots when the worker/agent runs on the DB host.' })],
    native: ['incremental', 'differential'], nativeNote: 'Binary log replay (requires log_bin).',
    snapshot: 'mariadb-backup (physical, needs datadir) or instance-wide consistent dump.',
    restore: true, browse: true, excludeTables: true, includeTables: true, pitr: 'binlog', selective: 'tables', mask: true, check: 'sql',
  },
  postgres: {
    label: 'PostgreSQL', defaultPort: 5432, fields: [...net(5432, 'postgres'),
      f('sslmode', 'SSL mode', 'select', { option: true, options: ['prefer', 'disable', 'require', 'verify-full'], default: 'prefer' }),
      f('maintenance_db', 'Maintenance database', 'text', { option: true, default: 'postgres' })],
    native: ['incremental', 'differential'], nativeNote: 'Cluster-level pg_basebackup --incremental (PostgreSQL 17+, summarize_wal=on, REPLICATION role). Restored with pg_combinebackup into a data directory.',
    snapshot: 'pg_basebackup physical cluster image (tar).',
    restore: true, browse: true, excludeTables: true, includeTables: true, pitr: false, selective: 'tables', mask: true, check: 'sql',
  },
  mssql: {
    label: 'SQL Server', defaultPort: 1433, fields: [...net(1433, 'sa'),
      f('trust_server_certificate', 'Trust server certificate', 'bool', { option: true, default: true }),
      f('native_share_server_path', 'Native backup share — path as seen by SQL Server', 'text', { option: true, placeholder: '/var/opt/mssql/backup or \\\\nas\\backup', help: 'Required for native/snapshot backups (BACKUP DATABASE writes server-side).' }),
      f('native_share_local_path', 'Native backup share — same folder as seen by Vaultbase', 'text', { option: true, placeholder: '/mnt/mssql-backup' })],
    native: ['incremental', 'differential'], nativeNote: 'BACKUP DATABASE … WITH DIFFERENTIAL and BACKUP LOG (FULL recovery model) through a shared folder.',
    snapshot: 'BACKUP DATABASE … WITH COPY_ONLY (via share) or sqlpackage .bacpac export.',
    restore: true, browse: false, includeTables: true, pitr: 'log', selective: false, mask: true, check: 'sql',
  },
  mongodb: {
    label: 'MongoDB', defaultPort: 27017, fields: [...net(27017, ''),
      f('auth_source', 'Auth source', 'text', { option: true, default: 'admin' }),
      f('tls', 'Use TLS', 'bool', { option: true }),
      f('uri', 'Connection URI (overrides host/port)', 'password', { secret: true, placeholder: 'mongodb+srv://…' })],
    native: ['incremental', 'differential'], nativeNote: 'Oplog slices (replica set required), replayed with mongorestore --oplogReplay.',
    snapshot: 'mongodump --oplog of the whole instance (point-in-time consistent).',
    restore: true, browse: false, pitr: 'oplog', selective: 'collections', mask: true, check: 'js',
  },
  sqlite: {
    label: 'SQLite', defaultPort: null, fields: [
      f('paths', 'Database file paths', 'list', { option: true, required: true, placeholder: '/data/app.db', help: 'One per line. Each path is a "database".' })],
    native: [], snapshot: 'VACUUM INTO (compacted, consistent image).',
    restore: true, browse: true, noNetwork: true, pitr: false, selective: 'tables', mask: true, check: 'sql',
  },
  firebird: {
    label: 'Firebird', defaultPort: 3050, fields: [...net(3050, 'SYSDBA'),
      f('paths', 'Database paths / aliases', 'list', { option: true, required: true, placeholder: '/firebird/data/app.fdb' })],
    native: [], snapshot: 'gbak in a snapshot transaction (-g), pinned.',
    restore: true, browse: false, pitr: false, selective: false, mask: false, check: false,
  },
  redis: {
    label: 'Redis', defaultPort: 6379, fields: [...net(6379, ''),
      f('db_index', 'Logical DB (logical mode)', 'number', { option: true, default: 0 }),
      f('format', 'Backup format', 'select', { option: true, options: ['rdb', 'logical'], default: 'rdb', help: 'rdb = redis-cli --rdb (download only). logical = DUMP/RESTORE stream (restorable from the UI).' }),
      f('tls', 'Use TLS', 'bool', { option: true })],
    native: [], snapshot: 'RDB snapshot (redis-cli --rdb).',
    restore: 'logical', browse: false, pitr: false, selective: 'keys', mask: false, check: 'command', tables: false,
  },
  valkey: {
    label: 'Valkey', defaultPort: 6379, fields: [...net(6379, ''),
      f('db_index', 'Logical DB (logical mode)', 'number', { option: true, default: 0 }),
      f('format', 'Backup format', 'select', { option: true, options: ['rdb', 'logical'], default: 'rdb' }),
      f('tls', 'Use TLS', 'bool', { option: true })],
    native: [], snapshot: 'RDB snapshot (valkey-cli/redis-cli --rdb).',
    restore: 'logical', browse: false, pitr: false, selective: 'keys', mask: false, check: 'command', tables: false,
  },
};

export const VOLUME_TYPES = {
  local: { label: 'Local filesystem', fields: [f('path', 'Absolute path', 'text', { required: true, location: true, placeholder: '/backups' })] },
  s3: {
    label: 'Amazon S3 / S3-compatible', fields: [
      f('bucket', 'Bucket', 'text', { required: true, location: true }),
      f('prefix', 'Prefix', 'text', { location: true }),
      f('region', 'Region', 'text', { default: 'us-east-1' }),
      f('access_key_id', 'Access key ID', 'text'),
      f('secret_access_key', 'Secret access key', 'password', { secret: true, help: 'Empty = AWS default credential chain (env, instance role, IRSA).' }),
      f('endpoint', 'Custom endpoint', 'text', { advanced: true, location: true, placeholder: 'https://minio.local:9000' }),
      f('public_endpoint', 'Public endpoint (presigned downloads)', 'text', { advanced: true }),
      f('force_path_style', 'Use path-style endpoint', 'bool', { advanced: true }),
      f('role_arn', 'IAM role ARN', 'text', { advanced: true }),
      f('role_session_name', 'Role session name', 'text', { advanced: true, default: 'vaultbase' }),
      f('sts_endpoint', 'STS endpoint', 'text', { advanced: true }),
      f('object_lock_mode', 'Object Lock (immutable backups)', 'select', { advanced: true, options: ['', 'GOVERNANCE', 'COMPLIANCE'], default: '', help: 'Needs a bucket created with Object Lock enabled. COMPLIANCE cannot be shortened or removed by anyone, including the root account.' }),
      f('object_lock_days', 'Keep immutable for (days)', 'number', { advanced: true, default: 30 }),
    ],
  },
  sftp: {
    label: 'SFTP', fields: [
      f('host', 'Host', 'text', { required: true, location: true }), f('port', 'Port', 'number', { default: 22 }),
      f('username', 'Username', 'text', { required: true }), f('password', 'Password', 'password', { secret: true }),
      f('private_key', 'Private key (optional)', 'textarea', { secret: true }), f('passphrase', 'Key passphrase', 'password', { secret: true }),
      f('root', 'Root directory', 'text', { location: true, default: '/' }), f('timeout', 'Connection timeout (s)', 'number', { default: 10 }),
    ],
  },
  ftp: {
    label: 'FTP / FTPS', fields: [
      f('host', 'Host', 'text', { required: true, location: true }), f('port', 'Port', 'number', { default: 21 }),
      f('username', 'Username', 'text'), f('password', 'Password', 'password', { secret: true }),
      f('root', 'Root directory', 'text', { location: true, default: '/' }), f('ssl', 'Enable SSL (FTPS)', 'bool'),
      f('passive', 'Passive mode', 'bool', { default: true }), f('timeout', 'Connection timeout (s)', 'number', { default: 90 }),
    ],
  },
  azure: {
    label: 'Azure Blob Storage', fields: [
      f('account_name', 'Storage account name', 'text', { required: true, location: true }),
      f('account_key', 'Account key', 'password', { secret: true, required: true }),
      f('container', 'Container', 'text', { required: true, location: true }), f('prefix', 'Prefix', 'text', { location: true }),
      f('endpoint_suffix', 'Endpoint suffix', 'text', { default: 'core.windows.net', advanced: true }),
      f('blob_endpoint', 'Custom blob endpoint (Azurite)', 'text', { advanced: true, location: true }),
    ],
  },
  gdrive: {
    label: 'Google Drive', fields: [
      f('client_id', 'Client ID', 'text', { required: true }), f('client_secret', 'Client secret', 'password', { secret: true, required: true }),
      f('refresh_token', 'Refresh token', 'password', { secret: true, required: true, help: 'Scope https://www.googleapis.com/auth/drive.file' }),
      f('folder_id', 'Folder ID (optional)', 'text', { location: true }),
    ],
  },
  smb: {
    label: 'Samba / SMB', fields: [
      f('host', 'Host', 'text', { required: true, location: true }), f('share', 'Share', 'text', { required: true, location: true }),
      f('username', 'Username', 'text'), f('password', 'Password', 'password', { secret: true }),
      f('domain', 'Domain / workgroup', 'text', { default: 'WORKGROUP' }), f('root', 'Root directory', 'text', { location: true }),
    ],
  },
};

export const NOTIFY_EVENTS = {
  backup_failed: 'Backup failed', restore_failed: 'Restore failed', files_missing: 'Snapshot files missing',
  backup_succeeded: 'Backup succeeded', restore_succeeded: 'Restore succeeded', agent_offline: 'Agent offline',
  drill_failed: 'Restore drill failed', drill_succeeded: 'Restore drill passed', replication_failed: 'Copy to replica volume failed',
};

/** Masking methods for restores into non-production targets. */
export const MASK_METHODS = {
  email: 'Fake e-mail (stable per value)', name: 'Fake name (stable per value)', hash: 'SHA-256 hash (keeps joins working)',
  redact: 'Replace with "REDACTED"', null: 'Set to NULL', fixed: 'Fixed value',
};
export const CHECK_KINDS = {
  min_tables: 'At least N tables/collections restored', query: 'Query result matches', max_age_hours: 'Restore point is at most N hours old',
};

export const NOTIFY_TYPES = {
  email: { label: 'Email', fields: [f('to', 'Recipients (comma separated)', 'text', { required: true }), f('smtp_url', 'SMTP URL (optional, overrides MAIL_* env)', 'password', { secret: true, placeholder: 'smtps://user:pass@smtp.example.com:465' })] },
  slack: { label: 'Slack', fields: [f('webhook_url', 'Incoming webhook URL', 'password', { secret: true, required: true })] },
  discord_webhook: { label: 'Discord (webhook)', fields: [f('webhook_url', 'Webhook URL', 'password', { secret: true, required: true })] },
  discord_bot: { label: 'Discord (bot)', fields: [f('bot_token', 'Bot token', 'password', { secret: true, required: true }), f('channel_id', 'Channel ID', 'text', { required: true })] },
  telegram: { label: 'Telegram', fields: [f('bot_token', 'Bot token', 'password', { secret: true, required: true }), f('chat_id', 'Chat ID', 'text', { required: true }), f('topic_id', 'Topic ID', 'text')] },
  pushover: { label: 'Pushover', fields: [f('app_token', 'App token', 'password', { secret: true, required: true }), f('user_key', 'User key', 'password', { secret: true, required: true })] },
  gotify: { label: 'Gotify', fields: [f('server_url', 'Server URL', 'text', { required: true }), f('app_token', 'App token', 'password', { secret: true, required: true })] },
  pushplus: { label: 'PushPlus', fields: [f('token', 'Token', 'password', { secret: true, required: true }), f('channel', 'Channel', 'select', { options: ['wechat', 'app', 'mail'], default: 'wechat' }), f('topic', 'Topic (group code)', 'text')] },
  ntfy: { label: 'ntfy', fields: [f('server_url', 'Server URL', 'text', { default: 'https://ntfy.sh' }), f('topic', 'Topic', 'text', { required: true }), f('token', 'Access token', 'password', { secret: true })] },
  teams: { label: 'Microsoft Teams', fields: [f('webhook_url', 'Workflow webhook URL', 'password', { secret: true, required: true })] },
  webhook: { label: 'Generic webhook', fields: [f('url', 'URL', 'text', { required: true }), f('secret', 'Webhook secret (X-Webhook-Token)', 'password', { secret: true })] },
};

/**
 * Split a submitted flat object into {config, secret} for a field schema, keeping existing secrets when left blank.
 * On an update (prevConfig given) a field the body leaves out keeps its current value, so a PATCH can be partial.
 */
export function splitFields(fields, input = {}, prevSecret = {}, prevConfig = null) {
  const config = {}, secret = { ...(prevSecret || {}) };
  for (const fd of fields) {
    let v = input[fd.key];
    if (v === undefined && !fd.secret && prevConfig && Object.hasOwn(prevConfig, fd.key)) { config[fd.key] = prevConfig[fd.key]; continue; }
    if (fd.type === 'number' && v !== undefined && v !== null && v !== '') v = Number(v);
    if (fd.type === 'bool') v = v === undefined ? fd.default ?? false : !!v;
    if (fd.type === 'list' && typeof v === 'string') v = v.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
    if (fd.secret) {
      if (v === '' || v === undefined) continue; // blank = keep current value
      if (v === null) { delete secret[fd.key]; continue; }
      secret[fd.key] = v;
    } else {
      config[fd.key] = v === undefined || v === '' ? fd.default ?? null : v;
    }
  }
  return { config, secret };
}

export function validateRequired(fields, config, secret) {
  for (const fd of fields) {
    if (!fd.required) continue;
    const v = fd.secret ? secret[fd.key] : config[fd.key];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) throw Object.assign(new Error(`${fd.label} is required`), { status: 422 });
  }
}

// Upload speed limit, offered on every volume type that streams uploads itself.
const LIMIT = f('bandwidth_limit_mbps', 'Upload speed limit (Mbit/s)', 'number', { advanced: true, help: 'Empty or 0 = unlimited. Useful for off-site links.' });
for (const k of ['local', 's3', 'sftp', 'ftp', 'azure', 'gdrive']) VOLUME_TYPES[k].fields.push(LIMIT);

// These maps are looked up with names from request bodies: without a prototype, "constructor" or
// "toString" is an unknown type like any other instead of a match.
for (const m of [SYSTEM_ROLES, BACKUP_TYPES, STRATEGIES, COMPRESSIONS, DB_TYPES, VOLUME_TYPES, NOTIFY_EVENTS, MASK_METHODS, CHECK_KINDS, NOTIFY_TYPES]) Object.setPrototypeOf(m, null);
