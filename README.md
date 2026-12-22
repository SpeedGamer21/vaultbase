<div align="center">

<img src="public/favicon.svg" width="72" alt="Vaultbase logo">

# Vaultbase

**Self-hosted database backups with full, incremental, differential and snapshot backups for nine engines.**

MySQL · MariaDB · PostgreSQL · SQL Server · MongoDB · SQLite · Firebird · Redis · Valkey

[![CI](https://github.com/SpeedGamer21/vaultbase/actions/workflows/ci.yml/badge.svg)](https://github.com/SpeedGamer21/vaultbase/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%E2%89%A522.16-339933?logo=node.js&logoColor=white)
![Docker](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white)

<img src="docs/screenshots/dashboard.png" alt="Vaultbase dashboard" width="900">

</div>

---

Vaultbase schedules, stores, verifies and restores backups of all your databases from one web UI.
It includes everything you would expect from a backup manager: retention policies, multi-cloud storage, SSH tunnels, remote agents,
notifications, SSO, 2FA, roles, a REST API and an MCP server.
**It also gives every engine incremental, differential and snapshot backups**, not only full dumps.

> Inspired by [Databasement](https://github.com/David-Crty/databasement). Vaultbase reimplements its feature set from scratch in Node.js and adds the extra backup types.

## Contents

- [Highlights](#highlights)
- [Screenshots](#screenshots)
- [Quick start](#quick-start)
- [User guide](#user-guide)
  - [1. Add a storage volume](#1-add-a-storage-volume)
  - [2. Add a database server](#2-add-a-database-server)
  - [3. Create a backup plan](#3-create-a-backup-plan)
  - [4. Run and monitor backups](#4-run-and-monitor-backups)
  - [5. Restore](#5-restore)
  - [6. Notifications, hooks and verification](#6-notifications-hooks-and-verification)
  - [7. Users, roles and SSO](#7-users-roles-and-sso)
  - [8. Remote agents](#8-remote-agents)
  - [9. API and MCP](#9-api-and-mcp)
- [Backup types explained](#backup-types-explained)
- [Engine support matrix](#engine-support-matrix)
- [Configuration reference](#configuration-reference)
- [Operations](#operations)
- [Development](#development)
- [Limitations](#limitations)
- [License](#license)

## Highlights

| | |
|---|---|
| 🗄️ **9 engines** | MySQL, MariaDB, PostgreSQL 12–19, SQL Server / Azure SQL, MongoDB, SQLite (local or over SSH), Firebird, Redis, Valkey |
| 🧩 **4 backup types** | Full, incremental, differential and snapshot, each with its own cron schedule in one plan |
| 🔁 **Two delta strategies** | A *universal* content-defined-chunking delta for every engine, or *native* binlog / WAL / oplog / `BACKUP LOG` chains |
| ☁️ **7 storage backends** | Local, S3 and S3-compatible, SFTP, FTP/FTPS, Azure Blob, Google Drive, SMB. Copy each backup to several volumes |
| 🔐 **Secure by default** | AES-256-GCM encrypted backups, secrets encrypted at rest, TOTP 2FA, OAuth/OIDC SSO, audit log |
| ♻️ **Chain-aware retention** | GFS (hourly, daily, weekly, monthly, yearly), N days, last N or forever. Never breaks an incremental chain |
| ✅ **Integrity** | SHA-256 per artifact, daily file verification, byte-exact reconstruction check on every restore |
| 🌐 **Reach anything** | SSH tunnels with in-app key generation, and outbound-only remote agents for private networks |
| 🔔 **11 notification channels** | Email, Slack, Discord (webhook or bot), Telegram, Pushover, Gotify, PushPlus, ntfy, Teams, webhook |
| 🤖 **Automation** | REST API with OpenAPI docs, an MCP server for AI assistants, hook scripts, scheduled restores |

## Screenshots

| Backup chain & details | Backup plan editor |
|---|---|
| <img src="docs/screenshots/backup-chain.png" alt="Backup detail with restore chain"> | <img src="docs/screenshots/plan-editor.png" alt="Backup plan editor"> |
| **Backups list** | **Restore dialog** |
| <img src="docs/screenshots/backups.png" alt="Backups list"> | <img src="docs/screenshots/restore.png" alt="Restore dialog"> |
| **Live job log** | **Data browser** |
| <img src="docs/screenshots/job-log.png" alt="Live job log"> | <img src="docs/screenshots/data-browser.png" alt="Data browser"> |
| **Add a server** | **Dark mode** |
| <img src="docs/screenshots/add-server.png" alt="Add database server"> | <img src="docs/screenshots/dashboard-dark.png" alt="Dark mode dashboard"> |

## Quick start

### Docker (recommended)

The image bundles every client tool: `mysqldump`/`mariadb-dump`, `mysqlbinlog`, `mariadb-backup`,
`pg_dump`/`pg_basebackup` 16, 17 and 18, `sqlcmd`, `sqlpackage`, `mongodump`/`mongosh`, `gbak`, `redis-cli`, `sqlite3` and `smbclient`.

```bash
git clone https://github.com/SpeedGamer21/vaultbase.git
cd vaultbase
cp .env.example .env          # optional: set APP_URL, mail, SSO…
docker compose up -d --build
```

Open **http://localhost:2226** and create the first account. It becomes the super admin.

### Node.js

Requires Node.js **22.16 or newer**, plus the client tools of the engines you want to back up.

```bash
git clone https://github.com/SpeedGamer21/vaultbase.git
cd vaultbase
npm ci
npm start                     # http://localhost:2226
```

> [!IMPORTANT]
> If `APP_KEY` is not set, one is generated into `data/app.key` on first start. **Back that key up.**
> Without it, the stored credentials and any encrypted backups cannot be decrypted.

## User guide

### 1. Add a storage volume

**Storage volumes → Add volume.** Pick a backend, fill in its settings and click **Test connection**.
The test writes a temporary file, reads it back and deletes it.

| Backend | Notes |
|---|---|
| Local | An absolute path. In Docker, mount it (the compose file mounts `./backups` as `/backups`). |
| S3 / compatible | Bucket and prefix. Credentials, or the AWS default chain (env, instance role, IRSA). Under **Advanced**: custom endpoint (MinIO, R2, Wasabi), path-style, IAM role ARN / STS. |
| SFTP | Password **or private key** auth, root directory. |
| FTP / FTPS | Passive mode, optional TLS. |
| Azure Blob | Account name and key, container, prefix. Custom endpoint for Azurite. |
| Google Drive | OAuth client and refresh token (scope `drive.file`), optional folder ID. |
| SMB | Share, domain/workgroup, root directory (SMB2/3). |

Once a volume holds backups, its location fields are locked so existing files never get orphaned. You can set an optional storage limit, shown as a usage meter.

### 2. Add a database server

**Database servers → Add server.** Choose the engine, enter the connection details and click **Test connection**.

- **Connect through**: pick an SSH tunnel config (see *SSH tunnels*) to reach databases behind a bastion.
  For SQLite over SSH, Vaultbase runs `sqlite3 .backup` on the remote host when possible, then fetches the copy over SFTP.
- **Executed by**: run jobs on the Vaultbase worker or on a [remote agent](#8-remote-agents).
- Engine-specific options:
  - MySQL/MariaDB `datadir`: enables physical snapshots when the worker or agent runs on the DB host.
  - PostgreSQL SSL mode.
  - SQL Server native backup share.
  - MongoDB auth source or full URI.
  - Redis/Valkey format: `rdb` (download only), or `logical`, which you can restore from the UI.

The server page lists its databases, plans and recent backups. **Browse data** opens the built-in data browser.

### 3. Create a backup plan

**Backup plans → New plan.** A plan defines *what*, *where*, *how*, *when* and *for how long*:

1. **Databases**: tick the ones to back up (loaded from the server) or type names or paths.
2. **Storage**: one or more volumes (each backup is copied to all of them), plus compression (`gzip`, `zstd`, `none`) and optional **encryption**.
3. **Strategy**:
   - **Delta (universal)**: works for every engine (see [below](#backup-types-explained)).
   - **Native**: uses the engine's own log or page tracking (MySQL/MariaDB, PostgreSQL 17+, MongoDB, SQL Server).
4. **Schedules**: add as many rows as you like, each a backup type plus a cron expression. The next run times appear as you type.
   A classic setup:

   | Type | Cron | Meaning |
   |---|---|---|
   | Full | `0 2 * * 0` | Sunday 02:00 |
   | Differential | `0 2 * * 1-6` | Monday to Saturday 02:00 |
   | Incremental | `0 */6 * * *` | Every 6 hours |
   | Snapshot | `0 3 1 * *` | 1st of the month |

5. **Retention**, applied per database:
   - **GFS**: keep everything from the last *N* hours, then the newest backup per day, ISO week, month and year for the counts you set.
   - **Keep N days**, **keep last N restore points**, or **keep forever**.
   - **Snapshots to keep**: snapshots rotate separately from the chain.
   - Retention never deletes a full or differential that a kept backup still needs. **Locked** backups (and their chains) are never deleted.
6. **Advanced**: exclude tables (MySQL/MariaDB/PostgreSQL), extra dump flags, **Preview command** (password masked), job timeout, pause schedules.

### 4. Run and monitor backups

- Click **Run** on a plan and choose the type. If an incremental or differential has no full to build on yet, it runs as a full automatically.
- **Jobs** shows every backup, restore, deletion, verification and retention run, refreshing live.
  Open a job to stream its log in real time, **cancel** it or **retry** a failed backup.
- **Backups** lists every artifact. Filter by server, type, status, *file missing* or *locked*, search, and bulk-delete.
  A backup's page shows its **restore chain** (base → … → this point) and the total download size.
  It also lists copies per volume, dependent backups, engine metadata (binlog position, oplog timestamp, delta statistics) and the SHA-256.
- **Download archive** gives the stored file. **Download restorable dump** decrypts, decompresses and, for delta chains, reconstructs a plain dump you can feed to native tools.

### 5. Restore

Click **Restore** on any completed backup. Vaultbase resolves the chain automatically:

- **Target server**: any server of the same engine family (MySQL ↔ MariaDB, Redis ↔ Valkey), under any database name.
- **Options**:
  - Drop and recreate the target.
  - Parallel `pg_restore --jobs=4`.
  - Transfer ownership to a PostgreSQL role.
  - Target data directory for physical images.
  - Whole-instance replay for MongoDB snapshots.
- Every artifact's checksum is verified, and delta reconstructions are checked against the original dump's SHA-256 before anything touches the target.

**Scheduled restores** replay the latest restore point of a source database onto a target on a cron schedule.
A typical use is *refresh staging from production every night*. Add a post-restore hook to anonymise the data.

### 6. Notifications, hooks and verification

- **Notifications → New channel**: pick a channel, the events (backup or restore failed or succeeded, files missing, agent offline) and click **Send test**.
- **Backup settings** has the default compression, success notifications, failed-record purge, and **hook scripts**:
  - *Before backup*, *after backup* and *after restore*, each a shell script with variables such as `BACKUP_DATABASE_NAME`, `BACKUP_TYPE`, `BACKUP_FILENAME`, `BACKUP_CHECKSUM` and `RESTORE_DATABASE_NAME`.
  - A failing hook is logged as a warning and never fails the backup.
- A daily job (`BACKUP_VERIFY_FILES_CRON`) checks that every artifact still exists on its volumes and flags missing ones on the dashboard.
  You can also trigger it with **Verify now**.
- Failed uploads are retried after 30 s, 2 min and 5 min without re-dumping.

### 7. Users, roles and SSO

- **Users**: add members by email, with a password or an emailed invitation, and assign a role per organization.
- **Roles**: Viewer, Operator, Member and Admin, plus custom roles (super admin). Built from 11 abilities:
  `run-backups`, `download-snapshots`, `delete-snapshots`, `operate-restores`, `use-adminer`, `manage-database-servers`,
  `manage-volumes`, `manage-agents`, `manage-backup-settings`, `manage-notifications`, `manage-users`. Viewing never needs an ability.
- **Organizations**: isolated tenants, each with its own servers, volumes, agents and backups. Switch between them from the sidebar.
- **Profile**: change password, enrol **TOTP 2FA** (with 8 one-time recovery codes), create API tokens, view active sessions.
- **SSO**: Google, GitHub, GitLab (including self-hosted) and any OIDC provider (Keycloak, Authentik, Okta, Dex…).
  Options include auto-creating users, auto-linking by verified email, mapping OIDC groups to roles, and an OAuth-only mode.
- **Audit log** records who changed what, including every data-browser query.

### 8. Remote agents

Use an agent when a database sits in a network Vaultbase cannot reach. The agent only makes **outbound HTTPS** calls.

1. **Agents → New agent** and copy the token (shown once).
2. Run it next to the database:
   ```bash
   docker run -d --restart unless-stopped \
     -e VAULTBASE_URL=https://vaultbase.example.com \
     -e VAULTBASE_AGENT_TOKEN=vba_xxx \
     vaultbase:latest agent
   ```
3. Edit the server and set **Executed by** to the agent.

The agent claims jobs, dumps, uploads straight to the volume (remote volumes only) and streams logs back.
Its heartbeat runs every 30 s. Backups re-queue after 10 minutes of silence, while restores are never retried.

### 9. API and MCP

- Create a token under **Profile → API tokens** and call `https://<host>/api/v1/...` with `Authorization: Bearer <token>`.
- Interactive endpoint list: **`/docs/api`**. OpenAPI 3.1 schema: **`/api/openapi.json`**. Rate limit: `API_RATE_LIMIT` per token per minute.

```bash
# run an incremental backup of a plan
curl -X POST https://vaultbase.example.com/api/v1/backup-plans/<plan-id>/run \
  -H "Authorization: Bearer vb_xxx" -H "Content-Type: application/json" \
  -d '{"type":"incremental"}'
```

**MCP**: point an MCP client (Claude Code, Cursor, VS Code…) at `POST https://<host>/mcp` with the same Bearer token.
Tools: `list_servers`, `list_plans`, `list_backups`, `run_backup`, `restore_backup`, `get_job`, `list_jobs`.

## Backup types explained

| Type | Stores | To restore you need | Best for |
|---|---|---|---|
| **Full** | The complete native dump | That file | Weekly baseline |
| **Incremental** | Changes since the **previous** backup of the chain | Full + every incremental up to that point | Frequent, smallest backups |
| **Differential** | Changes since the **last full** | Full + that one differential | Daily, fast restores |
| **Snapshot** | A point-in-time consistent image (physical where possible) | That file | Monthly or pre-migration checkpoints, kept outside the rotation |

### The delta strategy (universal)

1. The engine's native dump is streamed through a **content-defined chunker** (Gear rolling hash, about 256 KiB chunks).
   Inserting or deleting data only disturbs the chunks around the change, so unchanged regions produce identical chunks.
2. A **full** backup stays a plain, standard dump file, usable without Vaultbase. Its chunk manifest is stored next to it (`.vbm`).
3. An **incremental** or **differential** is a `VBKD1` container. It holds only the chunks missing from its reference set (the whole chain, or just the full), plus the full ordered manifest.
4. **Restore** rebuilds the dump byte for byte from base + chain, verifies it against the original SHA-256, then runs the engine's normal restore tool.
   That means a delta chain can be restored into a database with a different name, or onto another server.

### The native strategy

| Engine | Incremental | Differential | Requirements |
|---|---|---|---|
| MySQL / MariaDB | Binlog slice since the previous backup | Binlog since the full | `log_bin=ON`, replication privileges. Restores into the same database name |
| PostgreSQL 17+ | `pg_basebackup --incremental` against the previous manifest | Against the full's manifest | `summarize_wal=on`, REPLICATION role. Cluster-level, rebuilt with `pg_combinebackup` |
| MongoDB | Oplog slice since the previous backup | Oplog since the full | Replica set. Replayed with `mongorestore --oplogReplay` |
| SQL Server | `BACKUP LOG` | `BACKUP DATABASE … WITH DIFFERENTIAL` | FULL recovery model for logs. A folder shared with SQL Server |

## Engine support matrix

| Engine | Full | Incr / Diff (delta) | Incr / Diff (native) | Snapshot | Restore | Data browser |
|---|:-:|:-:|:-:|---|:-:|:-:|
| MySQL | `mysqldump` | ✅ | ✅ binlog | xtrabackup or consistent dump | ✅ | ✅ |
| MariaDB | `mariadb-dump` | ✅ | ✅ binlog | mariadb-backup or consistent dump | ✅ | ✅ |
| PostgreSQL | `pg_dump -Fc` | ✅ | ✅ PG 17+ | `pg_basebackup` physical | ✅ | ✅ |
| SQL Server | `sqlpackage` .dacpac | ✅ | ✅ DIFF / LOG | `COPY_ONLY` .bak or .bacpac | ✅ | – |
| MongoDB | `mongodump --archive` | ✅ | ✅ oplog | `mongodump --oplog` | ✅ | – |
| SQLite | online backup API | ✅ | – | `VACUUM INTO` | ✅ | ✅ |
| Firebird | `gbak -b -g` | ✅ | – | gbak snapshot transaction | ✅ | – |
| Redis / Valkey | RDB or logical | ✅ | – | RDB | logical format | – |

## Configuration reference

All settings are environment variables (or a `.env` file). See [`.env.example`](.env.example) for the full list.

| Variable | Default | Purpose |
|---|---|---|
| `APP_KEY` | generated | Encrypts credentials (and backups by default). `node src/cli.js key:generate` |
| `APP_PREVIOUS_KEYS` | – | Old keys still accepted during rotation |
| `APP_URL` | `http://localhost:2226` | Public URL (links, OAuth callbacks, secure cookies when `https`) |
| `PORT` | `2226` | HTTP port |
| `DATA_DIR` | `./data` | Metadata SQLite DB, app key, temporary files |
| `APP_DISPLAY_TIMEZONE` | `UTC` | Timezone of cron schedules |
| `WORKER_CONCURRENCY` | `2` | Parallel jobs per worker or agent |
| `ENABLE_QUEUE_WORKER` | `true` | Run jobs and the scheduler in this process |
| `BACKUP_ENCRYPTION_KEY` | `APP_KEY` | Key for encrypted backups |
| `BACKUP_VERIFY_FILES` / `_CRON` | `true` / `0 4 * * *` | Daily file verification |
| `UPLOAD_RETRY_DELAYS` | `30,120,300` | Upload retry back-off (seconds) |
| `API_RATE_LIMIT` | `300` | Requests per minute per token (0 = off) |
| `TRUSTED_PROXIES` | private ranges | Reverse proxies to trust (`*` = all) |
| `MAIL_*` / `MAIL_URL` | – | SMTP for resets, invitations and email notifications |
| `OAUTH_*` | – | Google, GitHub, GitLab and OIDC SSO, role mapping, OAuth-only mode |
| `PG_BIN_DIRS` | auto | Where to look for versioned PostgreSQL clients (`{v}` = major) |
| `VB_BIN_<TOOL>` | PATH | Override any tool path, e.g. `VB_BIN_MYSQLDUMP` |
| `VAULTBASE_URL` / `VAULTBASE_AGENT_TOKEN` | – | Agent mode |

## Operations

```bash
node src/cli.js user:reset-password admin@example.com [newPassword]
node src/cli.js user:disable-2fa admin@example.com
node src/cli.js user:make-super-admin someone@example.com
node src/cli.js key:generate
node src/cli.js key:reencrypt      # after moving the old key into APP_PREVIOUS_KEYS
# in Docker: docker compose exec vaultbase docker-entrypoint.sh cli user:reset-password admin@example.com
```

- **Back up `DATA_DIR`**: it holds the metadata database (servers, plans, backup index) and `app.key`.
- Put Vaultbase behind a TLS reverse proxy and set `APP_URL=https://…` so cookies are marked `Secure`.
- `GET /health` serves health checks. `GET /health/debug` (only when `APP_DEBUG=true`) shows proxy and header information.

## Development

```bash
npm ci
npm test        # unit + end-to-end tests (node:test)
npm start
```

```
src/server.js            Express app, OpenAPI document, startup
src/backup/artifact.js   chunking, delta containers, compression/encryption pipeline, reconstruction
src/backup/engine.js     payload → backup/restore executor (shared by the worker and agents)
src/drivers/*.js         one driver per engine: dump, restore, native chains, snapshot, browse
src/storage/*.js         volume adapters
src/jobs/                queue, cron scheduler, chain resolution, retention, verification
src/api/*.js             REST routes, agent API, MCP server
public/                  single-page UI (vanilla JS, no build step)
```

The test suite starts a real server and drives it with SQLite. It runs full → incremental → incremental → differential → incremental → snapshot,
restores every point and checks row counts, then checks raw downloads, chain-safe deletion, locking, file verification, API tokens, MCP and 2FA.
Unit tests cover chunk determinism and shift resistance, byte-exact delta reconstruction (gzip, zstd, encryption), GFS retention and TOTP.

## Limitations

- Engines other than SQLite run through their official CLI tools. Validate each one against your own servers before production use.
- Native MySQL and MongoDB chains replay logs that reference the original database name, so restore them under the same name. Delta chains don't have this limit.
- PostgreSQL native chains and physical snapshots (PostgreSQL, xtrabackup, mariadb-backup) rebuild a **data directory**. Start a stopped server on it; they are not restored live.
- RDB files (Redis/Valkey) can't be loaded remotely. Use the `logical` format for backups you can restore from the UI.
- Delta incrementals save the most on larger databases. A database smaller than one chunk (about 256 KiB) is stored whole.

## License

[MIT](LICENSE)
