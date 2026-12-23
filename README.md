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
  - [Standalone binary: Linux and Windows](#standalone-binary-linux-systemd-and-windows-exe)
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
  - [10. Recovery tools](#10-recovery-tools)
  - [11. Monitoring](#11-monitoring)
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
| ⏪ **Point-in-time recovery** | Pick a moment on a timeline: binlog, oplog and `BACKUP LOG` chains replay up to that second |
| 🎯 **Table-level restore** | Bring back one table or collection in place, or next to the live one with a suffix |
| 🧪 **Restore drills** | Scheduled restores into a scratch database with row-count, query and age checks, then cleanup |
| 🛡️ **Ransomware resistance** | Replica volumes, self-healing copies and S3 Object Lock (WORM) that retention never touches |
| 🎭 **Masked restores** | Hash, redact or fake emails and names while restoring production into staging |
| 📈 **Observability** | Prometheus `/metrics`, storage growth forecast, per-volume upload speed limits |
| 🤖 **Automation** | REST API with OpenAPI docs, an MCP server for AI assistants, hook scripts, scheduled restores |

## Screenshots

| Backup chain & details | Backup plan editor |
|---|---|
| <img src="docs/screenshots/backup-chain.png" alt="Backup detail with restore chain"> | <img src="docs/screenshots/plan-editor.png" alt="Backup plan editor"> |
| **Backups list** | **Restore dialog** |
| <img src="docs/screenshots/backups.png" alt="Backups list"> | <img src="docs/screenshots/restore.png" alt="Restore dialog"> |
| **Live job log** | **Data browser** |
| <img src="docs/screenshots/job-log.png" alt="Live job log"> | <img src="docs/screenshots/data-browser.png" alt="Data browser"> |
| **Add a server** | **Dashboard with drills and storage forecast** |
| <img src="docs/screenshots/add-server.png" alt="Add database server"> | <img src="docs/screenshots/dashboard-dark.png" alt="Dark mode dashboard"> |
| **Point-in-time recovery** | **Restore drill with checks** |
| <img src="docs/screenshots/point-in-time.png" alt="Point-in-time restore dialog"> | <img src="docs/screenshots/restore-drill.png" alt="Restore drill editor"> |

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

### Standalone binary: Linux (systemd) and Windows (.exe)

No Docker and no Node.js needed: Vaultbase ships as one self-contained executable per platform.
Download it from the [latest release](https://github.com/SpeedGamer21/vaultbase/releases/latest).

| Platform | File |
|---|---|
| Linux x86_64 (glibc 2.28+: Debian 10+, Ubuntu 20.04+, RHEL/Rocky/Alma 8+, SUSE 15+) | `vaultbase-linux-x64` |
| Linux ARM64 (Raspberry Pi OS 64-bit, Graviton, Ampere…) | `vaultbase-linux-arm64` |
| Windows 10/11, Server 2016+ (x64) | `vaultbase-win-x64.exe` |

The binary runs the server, the agent and the CLI:

```text
vaultbase [server]        web UI + API + job worker + scheduler
vaultbase agent           remote agent (VAULTBASE_URL, VAULTBASE_AGENT_TOKEN)
vaultbase cli <command>   user:reset-password, user:disable-2fa, key:generate, …
vaultbase version
```

It reads its settings from environment variables, a `.env` file in the working directory, or the file named by `VAULTBASE_ENV_FILE`.
Database client tools (`mysqldump`, `pg_dump`, `mongodump`…) are **not** inside the binary: install the ones for your engines.

#### Linux: install as a systemd service

```bash
curl -fsSL https://raw.githubusercontent.com/SpeedGamer21/vaultbase/main/deploy/linux/install.sh | sudo bash -s -- \
  --url https://backup.example.com --with-clients
```

The installer:

- downloads the binary for your CPU and checks it against the release's `SHA256SUMS`;
- creates a `vaultbase` system user, `/var/lib/vaultbase` (data, with `backups/` for a Local volume) and `/etc/vaultbase/vaultbase.env` with a generated `APP_KEY`;
- installs a hardened `vaultbase.service` (read-only OS, private `/tmp`, restart on failure) and starts it.

Options: `--port`, `--url`, `--version vX.Y.Z`, `--binary ./vaultbase-linux-x64` (offline install),
`--with-clients` (apt, dnf or zypper), `--no-start`. **Upgrade** by running it again: the config and data are kept.
Remove with `--uninstall`, add `--purge` to also delete the config and data.

```bash
systemctl status vaultbase          # state
journalctl -u vaultbase -f          # logs
sudo -u vaultbase VAULTBASE_ENV_FILE=/etc/vaultbase/vaultbase.env vaultbase cli user:reset-password admin@example.com
```

Local volumes outside `/var/lib/vaultbase` must be writable by the `vaultbase` user and added with
`systemctl edit vaultbase` → `[Service]` `ReadWritePaths=/mnt/backups`.

#### Windows: install the .exe

From an **elevated** PowerShell:

```powershell
irm https://raw.githubusercontent.com/SpeedGamer21/vaultbase/main/deploy/windows/install.ps1 -OutFile install.ps1
.\install.ps1 -AppUrl http://backup-server:2226 -OpenFirewall
```

The installer puts `vaultbase.exe` in `C:\Program Files\Vaultbase`, and data, config (`.env` with a generated `APP_KEY`)
and `vaultbase.log` in `C:\ProgramData\Vaultbase` (readable only by SYSTEM and Administrators).
It registers a **Vaultbase** scheduled task that starts at boot as SYSTEM and restarts on failure.
Control it with `Start-ScheduledTask Vaultbase` / `Stop-ScheduledTask Vaultbase`.

Options: `-Port`, `-AppUrl`, `-OpenFirewall`, `-Version vX.Y.Z`, `-Binary .\vaultbase-win-x64.exe` (offline install), `-NoStart`.
Re-run it to **upgrade**. Remove with `-Uninstall`, add `-Purge` to also delete the data.

To just try it, double-click `vaultbase-win-x64.exe` (or run it from a terminal) and open http://localhost:2226. Data goes to a `data` folder next to where you started it.
Install the client tools you need (PostgreSQL, MySQL/MariaDB, MongoDB Database Tools, sqlcmd) and make sure they are on `PATH`.

#### Agents

Both installers also set up a remote agent instead of the server:

```bash
sudo bash install.sh --agent --server-url https://backup.example.com --token vba_xxx
```
```powershell
.\install.ps1 -Agent -ServerUrl https://backup.example.com -Token vba_xxx
```

#### Build the binary yourself

```bash
npm ci
npm run build:binary      # needs Node.js 25.5+; writes dist/vaultbase or dist/vaultbase.exe for this platform
```

### Kubernetes (Helm)

```bash
helm install vaultbase ./deploy/helm/vaultbase \
  --set appUrl=https://vaultbase.example.com \
  --set ingress.enabled=true --set ingress.host=vaultbase.example.com
```

The chart runs a single replica with the `Recreate` strategy (one process owns the SQLite metadata database and the scheduler).
It keeps the data PVC and the generated `APP_KEY` Secret on uninstall. Set `agent.enabled=true` and `agent.token` to run a remote agent,
and `serviceMonitor.enabled=true` with `metricsToken` for the Prometheus Operator. All options are in [`values.yaml`](deploy/helm/vaultbase/values.yaml).
The image is published to `ghcr.io/speedgamer21/vaultbase` from `main` and version tags.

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
   **Tables** (MySQL/MariaDB/PostgreSQL/SQL Server): for each database, keep **All tables** or pick **Only the tables I choose**
   from the live list (filter, select shown, clear shown). Partial backups:
   - need the **Delta** strategy, because engine logs always cover the whole database. Snapshots also copy everything.
   - restore by replacing only the tables they contain: the target database is never dropped, so its other tables are left as they are.
   - fail if a chosen table no longer exists, so a renamed or dropped table can't be missed silently. Untick it in the plan.
   - on SQL Server, the `.dacpac` holds every table's structure but only the chosen tables' data
     (`ExtractAllTableData=false` plus one `TableData` per table). A restore also brings other tables' structure back to the
     backup's. If that would lose data, for example a column added since the backup, the restore stops
     (`BlockOnPossibleDataLoss=true`) and you can restore into a new database instead.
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
  - **Only some tables** (or collections, or Redis key patterns): see [table-level restore](#table-level-restore).
  - **Masking rules**: see [masked restores](#masked-restores).
- Every artifact's checksum is verified, and delta reconstructions are checked against the original dump's SHA-256 before anything touches the target.

**Scheduled restores** replay the latest restore point of a source database onto a target on a cron schedule.
A typical use is *refresh staging from production every night*. Add a post-restore hook to anonymise the data.

### 6. Notifications, hooks and verification

- **Notifications → New channel**: pick a channel, the events (backup or restore failed or succeeded, files missing, agent offline) and click **Send test**.
- **Backup settings** has the default compression, success notifications, failed-record purge, and **hook scripts**:
  - *Before backup*, *after backup* and *after restore*, each a shell script with variables such as `BACKUP_DATABASE_NAME`, `BACKUP_TYPE`, `BACKUP_FILENAME`, `BACKUP_CHECKSUM` and `RESTORE_DATABASE_NAME`.
  - A failing hook is logged as a warning and never fails the backup.
  - Hooks run as shell commands on the worker or agent host, so only a **super admin** can change them. Organization admins can still edit the other settings.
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
Tools: `list_servers`, `list_plans`, `list_backups`, `run_backup`, `restore_backup`, `restore_point_in_time`, `recovery_window`,
`list_drills`, `run_drill`, `storage_forecast`, `get_job`, `list_jobs`.

### 10. Recovery tools

#### Point-in-time recovery

Open a server and click **Restore to a point in time**, or **Point in time…** on a backup. The timeline shows two things:

- **Green ranges**: covered by a native log chain (MySQL/MariaDB binlog, MongoDB oplog, SQL Server log backups). Any second inside them can be restored.
- **Dots**: every other restore point. A time outside a green range restores the closest earlier backup, and the dialog tells you which one.

Tick **Capture latest changes first** to take an incremental right before restoring, so "five minutes ago" works even between scheduled backups.
For PostgreSQL, the native chain rebuilds a data directory: see [Limitations](#limitations).

#### Table-level restore

In the restore dialog, pick tables from the list (or type them, one per line).

- **Replace in place**: the selected tables are dropped and restored. Every other table is left alone.
- **Restore next to the live tables**: add a suffix such as `_restored`. Tables, indexes and sequences are renamed, so you can compare and copy rows back by hand.

| Engine | Selection | Rename |
|---|---|---|
| MySQL / MariaDB | tables from the dump | ✅ |
| PostgreSQL | `pg_restore -L` TOC entries (tables, indexes, constraints, sequences) | ✅ |
| SQLite | tables and their indexes and triggers | ✅ |
| MongoDB | collections (`--nsInclude`) | ✅ |
| Redis / Valkey | key patterns such as `session:*` (never flushes) | – |

#### Masked restores

Add masking rules to a restore, scheduled restore or drill: table, column and a method.

| Method | Result |
|---|---|
| `email` | `user_<hash>@example.invalid`: the same input gives the same address (MongoDB: derived from the document `_id`) |
| `name` | `Person <hash>` |
| `hash` | SHA-256 of the value, which keeps uniqueness and joins (MongoDB 7+: its 64-bit hashed-index key) |
| `redact` | `REDACTED` |
| `null` | `NULL` |
| `fixed` | a value you choose |

Masking runs on the target right after the restore and before the post-restore hook. It is available for MySQL, MariaDB, PostgreSQL, SQL Server, SQLite and MongoDB.

#### Restore drills

A backup you have never restored is a guess. **Restore drills** prove it on a schedule:

1. Pick a source database and a **scratch target** (it is overwritten, then dropped).
2. Add checks:
   - *At least N tables*.
   - *Query*: a read-only SQL query (or a MongoDB `coll.countDocuments({...})`, or a Redis command such as `DBSIZE`) compared with `>=`, `=`, `contains` and more.
   - *Newest backup at most N hours old*.
3. Set a cron, or click **Run now**.

Each run restores the latest backup, records the row count of every table, evaluates the checks and drops the scratch copy.
A failed check fails the job, and the `drill_failed` notification fires. The dashboard shows drill health.

#### Replica volumes and immutable copies

- **Replica volumes** (plan form): after each backup, a separate `replicate` job copies it to more volumes, such as an offsite bucket.
  Tick **Copy existing backups** to back-fill. On the backups list, **Copy selected to volume…** copies a selection together with its chain.
- **Self-healing**: when file verification finds a missing copy and another copy survives, Vaultbase rewrites the missing one automatically.
- **S3 Object Lock**: on an S3 volume, set *Object Lock* to `GOVERNANCE` or `COMPLIANCE` and a number of days.
  The bucket must have Object Lock enabled; **Test** checks it. Locked copies show a 🔒 badge, and retention and manual deletes skip them until the lock expires.
- **Bandwidth limit** (any remote volume, advanced): caps upload speed in Mbit/s so daytime backups don't saturate a link.
- **Compression level** (plan form): gzip 1–9, zstd 1–19. Higher is smaller and slower.

### 11. Monitoring

`GET /metrics` serves Prometheus text format. Authenticate with `Authorization: Bearer <METRICS_TOKEN>` (all organizations) or an API token (its organization).

```yaml
scrape_configs:
  - job_name: vaultbase
    metrics_path: /metrics
    authorization: { credentials: <METRICS_TOKEN> }
    static_configs: [{ targets: ['vaultbase:2226'] }]
```

Main series: `vaultbase_backup_last_success_timestamp_seconds`, `vaultbase_backup_last_status`, `vaultbase_backup_last_size_bytes`,
`vaultbase_backup_last_duration_seconds`, `vaultbase_backups_stored_bytes`, `vaultbase_backup_files_missing`, `vaultbase_volume_used_bytes`,
`vaultbase_volume_limit_bytes`, `vaultbase_jobs{status}`, `vaultbase_agents_online`, `vaultbase_drill_last_passed`.

```yaml
# alert when a database has not had a successful backup for 26 hours
- alert: VaultbaseBackupStale
  expr: time() - vaultbase_backup_last_success_timestamp_seconds > 26 * 3600
```

The dashboard's **Storage forecast** fits a trend to daily usage. It shows growth per day, a 30-day projection and the days until each volume with a limit is full.
The same data is at `GET /api/v1/storage-forecast`.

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

| Engine | Full | Incr / Diff (delta) | Incr / Diff (native) | Snapshot | Restore | Point in time | Table-level | Masking | Data browser |
|---|:-:|:-:|:-:|---|:-:|:-:|:-:|:-:|:-:|
| MySQL | `mysqldump` | ✅ | ✅ binlog | xtrabackup or consistent dump | ✅ | ✅ binlog | ✅ | ✅ | ✅ |
| MariaDB | `mariadb-dump` | ✅ | ✅ binlog | mariadb-backup or consistent dump | ✅ | ✅ binlog | ✅ | ✅ | ✅ |
| PostgreSQL | `pg_dump -Fc` | ✅ | ✅ PG 17+ | `pg_basebackup` physical | ✅ | restore points | ✅ | ✅ | ✅ |
| SQL Server | `sqlpackage` .dacpac | ✅ | ✅ DIFF / LOG | `COPY_ONLY` .bak or .bacpac | ✅ | ✅ `STOPAT` | – | ✅ | – |
| MongoDB | `mongodump --archive` | ✅ | ✅ oplog | `mongodump --oplog` | ✅ | ✅ oplog | ✅ | ✅ | – |
| SQLite | online backup API | ✅ | – | `VACUUM INTO` | ✅ | restore points | ✅ | ✅ | ✅ |
| Firebird | `gbak -b -g` | ✅ | – | gbak snapshot transaction | ✅ | restore points | – | – | – |
| Redis / Valkey | RDB or logical | ✅ | – | RDB | logical format | restore points | key patterns | – | – |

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
| `METRICS_TOKEN` | – | Bearer token for `GET /metrics` across all organizations |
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

# integration tests against real engines in Docker (Linux)
bash ci/engines.sh up mysql postgres
PATH=/tmp/vb-wrap:$PATH PG_BIN_DIRS=/tmp/vb-wrap VB_IT=1 VB_IT_ENGINES=mysql,postgres \
  node --test test/integration/engines.test.js
bash ci/engines.sh down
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
The **integration workflow** starts every engine in Docker (MySQL 8.4, MariaDB 11.4, PostgreSQL 17, MongoDB 8 replica set, SQL Server 2022,
Firebird 5, Redis 7, Valkey 8, MinIO) and runs real backups of every type, native chains, point-in-time restores, table-level and masked restores,
a drill, and Object Lock. It also starts PostgreSQL on a rebuilt data directory to prove the physical chain works.
The client tools are thin wrappers around each container's own binaries ([`ci/engines.sh`](ci/engines.sh)).
Unit tests cover chunk determinism and shift resistance, byte-exact delta reconstruction (gzip, zstd, encryption), GFS retention and TOTP.

## Limitations

- Engines other than SQLite run through their official CLI tools. Validate each one against your own servers before production use.
- Native MySQL and MongoDB chains replay logs that reference the original database name, so restore them under the same name. Delta chains don't have this limit.
- PostgreSQL native chains and physical snapshots (PostgreSQL, xtrabackup, mariadb-backup) rebuild a **data directory**. Start a stopped server on it; they are not restored live.
- RDB files (Redis/Valkey) can't be loaded remotely. Use the `logical` format for backups you can restore from the UI.
- Point-in-time recovery is second-accurate (binlog and oplog timestamps), and needs a native plan. Other engines restore the closest earlier backup.
- Table-level restore of a native chain is not supported. Use a delta-strategy backup.
- Masking runs SQL on the restored copy. Check the result before you hand a staging database to anyone. A masked value longer than its column (a SHA-256 hash is 64 characters) fails on strict MySQL/SQL Server columns.
- Drills restore under a scratch name, so for native MySQL/MariaDB and MongoDB plans they test the newest **full** backup (log slices only replay under the original name).
- Delta incrementals save the most on larger databases. A database smaller than one chunk (about 256 KiB) is stored whole.

## License

[MIT](LICENSE)
