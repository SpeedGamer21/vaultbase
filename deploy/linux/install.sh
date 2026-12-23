#!/usr/bin/env bash
# Vaultbase installer for Linux (systemd). Installs the standalone binary, a system user, a config file with a
# generated APP_KEY and a hardened systemd service. Re-run it to upgrade; your config and data are kept.
#
#   curl -fsSL https://raw.githubusercontent.com/SpeedGamer21/vaultbase/main/deploy/linux/install.sh | sudo bash
#   sudo bash install.sh --url https://backup.example.com --port 2226 --with-clients
#   sudo bash install.sh --agent --server-url https://backup.example.com --token vba_xxx
#   sudo bash install.sh --uninstall [--purge]
set -euo pipefail

REPO="SpeedGamer21/vaultbase"
VERSION="latest"; BINARY=""; PORT="2226"; APP_URL=""; AGENT=0; SERVER_URL=""; TOKEN=""
WITH_CLIENTS=0; UNINSTALL=0; PURGE=0; NO_START=0

BIN=/usr/local/bin/vaultbase
CONF_DIR=/etc/vaultbase
DATA_DIR=/var/lib/vaultbase
SVC_USER=vaultbase

usage() {
  cat <<EOF
Usage: install.sh [options]
  --version vX.Y.Z     release to install (default: latest)
  --binary PATH        install this local binary instead of downloading one
  --port N             HTTP port (default 2226)
  --url URL            public URL of the web UI (default http://<hostname>:<port>)
  --with-clients       also install database client tools from the distribution (mysqldump, pg_dump, …)
  --agent              install a remote agent instead of the server
  --server-url URL     agent: URL of the Vaultbase server
  --token TOKEN        agent: agent token (Agents → New agent)
  --no-start           install but do not start the service
  --uninstall          remove the service and binary (keeps config and data)
  --purge              with --uninstall: also delete $CONF_DIR and $DATA_DIR (all backup metadata and the APP_KEY)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift ;;
    --binary) BINARY="$2"; shift ;;
    --port) PORT="$2"; shift ;;
    --url) APP_URL="$2"; shift ;;
    --with-clients) WITH_CLIENTS=1 ;;
    --agent) AGENT=1 ;;
    --server-url) SERVER_URL="$2"; shift ;;
    --token) TOKEN="$2"; shift ;;
    --no-start) NO_START=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash install.sh …)"
command -v systemctl >/dev/null || die "systemd is required. Without it, run the binary directly: vaultbase server"

SERVICE=vaultbase; [ "$AGENT" -eq 1 ] && SERVICE=vaultbase-agent
UNIT=/etc/systemd/system/$SERVICE.service

# ------------------------------------------------------------------ uninstall
if [ "$UNINSTALL" -eq 1 ]; then
  for s in vaultbase vaultbase-agent; do
    if [ -f "/etc/systemd/system/$s.service" ]; then
      say "Removing service $s"
      systemctl disable --now "$s" 2>/dev/null || true
      rm -f "/etc/systemd/system/$s.service"
    fi
  done
  systemctl daemon-reload
  rm -f "$BIN"
  if [ "$PURGE" -eq 1 ]; then
    say "Deleting $CONF_DIR and $DATA_DIR"
    rm -rf "$CONF_DIR" "$DATA_DIR"
    id "$SVC_USER" >/dev/null 2>&1 && userdel "$SVC_USER" 2>/dev/null || true
  else
    say "Kept $CONF_DIR and $DATA_DIR (use --purge to delete them)"
  fi
  exit 0
fi

# ------------------------------------------------------------------ binary
case "$(uname -m)" in
  x86_64|amd64) TARGET=linux-x64 ;;
  aarch64|arm64) TARGET=linux-arm64 ;;
  *) die "unsupported architecture $(uname -m) (x86_64 and aarch64 are available)" ;;
esac
ldd --version 2>&1 | grep -qi musl && die "musl-based systems (Alpine) are not supported by the binary: use the Docker image"

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
if [ -n "$BINARY" ]; then
  [ -f "$BINARY" ] || die "no such file: $BINARY"
  cp "$BINARY" "$TMP/vaultbase"
else
  command -v curl >/dev/null || die "curl is required to download the binary"
  if [ "$VERSION" = latest ]; then BASE="https://github.com/$REPO/releases/latest/download"; else BASE="https://github.com/$REPO/releases/download/$VERSION"; fi
  say "Downloading vaultbase-$TARGET ($VERSION)"
  curl -fL --progress-bar -o "$TMP/vaultbase" "$BASE/vaultbase-$TARGET" || die "download failed: is there a published release for $TARGET?"
  if curl -fsSL -o "$TMP/SHA256SUMS" "$BASE/SHA256SUMS"; then
    want=$(awk -v f="vaultbase-$TARGET" '$2 == f || $2 == "*"f {print $1}' "$TMP/SHA256SUMS")
    got=$(sha256sum "$TMP/vaultbase" | awk '{print $1}')
    [ -n "$want" ] && [ "$want" = "$got" ] || die "checksum mismatch for vaultbase-$TARGET"
    say "Checksum verified"
  fi
fi
chmod 755 "$TMP/vaultbase"
"$TMP/vaultbase" version >/dev/null || die "the binary does not run on this system (it needs glibc 2.28+)"
NEW_VERSION=$("$TMP/vaultbase" version)

# ------------------------------------------------------------------ user, directories, config
if ! id "$SVC_USER" >/dev/null 2>&1; then
  say "Creating system user $SVC_USER"
  useradd --system --home-dir "$DATA_DIR" --no-create-home --shell "$(command -v nologin || echo /bin/false)" "$SVC_USER"
fi
install -d -m 750 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR" "$DATA_DIR/backups"
install -d -m 750 -o root -g "$SVC_USER" "$CONF_DIR"

ENV_FILE=$CONF_DIR/$SERVICE.env
if [ ! -f "$ENV_FILE" ]; then
  say "Writing $ENV_FILE"
  if [ "$AGENT" -eq 1 ]; then
    [ -n "$SERVER_URL" ] && [ -n "$TOKEN" ] || die "--agent needs --server-url and --token"
    cat > "$ENV_FILE" <<EOF
# Vaultbase agent. Restart after editing: systemctl restart vaultbase-agent
VAULTBASE_URL=$SERVER_URL
VAULTBASE_AGENT_TOKEN=$TOKEN
DATA_DIR=$DATA_DIR/agent
WORKER_CONCURRENCY=2
EOF
  else
    [ -n "$APP_URL" ] || APP_URL="http://$(hostname -f 2>/dev/null || hostname):$PORT"
    KEY="base64:$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
    cat > "$ENV_FILE" <<EOF
# Vaultbase server. All options: https://github.com/$REPO#configuration-reference
# Restart after editing: systemctl restart vaultbase
PORT=$PORT
APP_URL=$APP_URL
DATA_DIR=$DATA_DIR
# Encrypts stored credentials and backups. BACK IT UP: without it, encrypted backups cannot be read.
APP_KEY=$KEY
# METRICS_TOKEN=
# MAIL_URL=smtp://user:pass@smtp.example.com:587
EOF
  fi
  chown root:"$SVC_USER" "$ENV_FILE"; chmod 640 "$ENV_FILE"
else
  say "Keeping existing $ENV_FILE"
fi

# ------------------------------------------------------------------ database client tools
if [ "$WITH_CLIENTS" -eq 1 ]; then
  say "Installing database client tools from the distribution"
  if command -v apt-get >/dev/null; then
    apt-get update -qq
    for p in sqlite3 redis-tools postgresql-client mariadb-client mariadb-backup firebird3.0-utils firebird-utils smbclient; do
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$p" >/dev/null 2>&1 && echo "  + $p" || true
    done
  elif command -v dnf >/dev/null; then
    for p in sqlite postgresql mariadb redis valkey samba-client; do dnf install -y -q "$p" >/dev/null 2>&1 && echo "  + $p" || true; done
  elif command -v zypper >/dev/null; then
    for p in sqlite3 postgresql mariadb-client redis samba-client; do zypper -n -q install "$p" >/dev/null 2>&1 && echo "  + $p" || true; done
  else
    echo "  unknown package manager: install the clients yourself"
  fi
  echo "  MongoDB tools (mongodump, mongosh) and SQL Server tools (sqlcmd, sqlpackage) come from their vendors:"
  echo "    https://www.mongodb.com/try/download/database-tools"
  echo "    https://learn.microsoft.com/sql/linux/sql-server-linux-setup-tools"
fi

# ------------------------------------------------------------------ install + service
WAS_ACTIVE=0; systemctl is-active --quiet "$SERVICE" 2>/dev/null && WAS_ACTIVE=1
[ "$WAS_ACTIVE" -eq 1 ] && { say "Stopping $SERVICE for the upgrade"; systemctl stop "$SERVICE"; }
install -m 755 "$TMP/vaultbase" "$BIN"
say "Installed $BIN ($NEW_VERSION)"

CMD=server; [ "$AGENT" -eq 1 ] && CMD=agent
cat > "$UNIT" <<EOF
[Unit]
Description=Vaultbase ${CMD} (database backups)
Documentation=https://github.com/$REPO
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
EnvironmentFile=$ENV_FILE
Environment=VAULTBASE_ENV_FILE=$ENV_FILE
WorkingDirectory=$DATA_DIR
ExecStart=$BIN $CMD
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
# Hardening: read-only OS, private /tmp. Local backup volumes must be under $DATA_DIR or listed in
# ReadWritePaths= (systemctl edit $SERVICE).
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=read-only
PrivateTmp=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1

if [ "$NO_START" -eq 1 ]; then
  say "Installed. Start it with: systemctl start $SERVICE"
  exit 0
fi
systemctl restart "$SERVICE"

if [ "$AGENT" -eq 1 ]; then
  sleep 2
  systemctl is-active --quiet "$SERVICE" || { journalctl -u "$SERVICE" -n 30 --no-pager; die "the agent did not start"; }
  say "Agent running. Logs: journalctl -u $SERVICE -f"
  exit 0
fi

PORT_NOW=$(awk -F= '$1 == "PORT" {print $2}' "$ENV_FILE"); PORT_NOW=${PORT_NOW:-2226}
if ! command -v curl >/dev/null; then
  sleep 3; systemctl is-active --quiet "$SERVICE" || { journalctl -u "$SERVICE" -n 40 --no-pager; die "Vaultbase did not start"; }
  say "Vaultbase $NEW_VERSION is running on port $PORT_NOW. Logs: journalctl -u $SERVICE -f"; exit 0
fi
for _ in $(seq 1 30); do
  if curl -fs "http://127.0.0.1:$PORT_NOW/health" >/dev/null 2>&1; then
    URL_NOW=$(awk -F= '$1 == "APP_URL" {print $2}' "$ENV_FILE")
    say "Vaultbase $NEW_VERSION is running: open $URL_NOW to create the first admin account"
    echo "    Config:  $ENV_FILE   (back up APP_KEY!)"
    echo "    Data:    $DATA_DIR   (use $DATA_DIR/backups as the path of a Local volume)"
    echo "    Logs:    journalctl -u $SERVICE -f"
    echo "    Upgrade: re-run this installer"
    exit 0
  fi
  sleep 1
done
journalctl -u "$SERVICE" -n 40 --no-pager
die "Vaultbase did not answer on port $PORT_NOW"
