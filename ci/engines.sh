#!/usr/bin/env bash
# Start every database engine in Docker for the integration tests, and expose each engine's own client tools
# on the host as small wrappers that run inside the matching container (same version as the server).
#   ci/engines.sh up [engine ...]     start (default: all) and write wrappers to $VB_WRAP (default /tmp/vb-wrap)
#   ci/engines.sh down                remove the containers
set -euo pipefail

WRAP="${VB_WRAP:-/tmp/vb-wrap}"
ALL=(mysql mariadb postgres mongodb mssql firebird redis valkey)
MSSQL_PW='Vaultbase!2026'

wrap() { # wrap <container> <name-on-host> <path-in-container>
  mkdir -p "$WRAP"
  cat > "$WRAP/$2" <<EOF
#!/bin/sh
exec docker exec -i -u "\$(id -u):\$(id -g)" -e HOME=/tmp -e TZ -e MYSQL_PWD -e PGPASSWORD -e PGSSLMODE -e PGCONNECT_TIMEOUT -e PGAPPNAME \\
  -e ISC_USER -e ISC_PASSWORD -e REDISCLI_AUTH -e SQLCMDPASSWORD -e VB_MONGO_URI -e VB_ARGS $1 $3 "\$@"
EOF
  chmod +x "$WRAP/$2"
}

wait_for() { # wait_for <label> <command...>
  local label=$1; shift
  for i in $(seq 1 90); do if "$@" >/dev/null 2>&1; then echo "$label ready"; return 0; fi; sleep 2; done
  echo "$label did not become ready" >&2; docker logs "vb-$label" 2>&1 | tail -50 >&2; return 1
}

up() {
  local engines=("$@"); [ ${#engines[@]} -eq 0 ] && engines=("${ALL[@]}")
  mkdir -p /tmp/vb-mssql-share && chmod 777 /tmp/vb-mssql-share
  # SQL Server (root in its container) writes backups there: a default ACL lets this user read and remove them.
  command -v setfacl >/dev/null && setfacl -d -m "u:$(id -u):rwX" -m m::rwX /tmp/vb-mssql-share || true
  for e in "${engines[@]}"; do
    docker rm -f "vb-$e" >/dev/null 2>&1 || true
    case $e in
      mysql) docker run -d --name vb-mysql --network host -v /tmp:/tmp -e MYSQL_ROOT_PASSWORD=root mysql:8.4 --port=3306 --server-id=1 --log-bin=mysql-bin ;;
      mariadb) docker run -d --name vb-mariadb --network host -v /tmp:/tmp -e MARIADB_ROOT_PASSWORD=root mariadb:11.4 --port=3307 --server-id=2 --log-bin=mariadb-bin --binlog-format=ROW ;;
      postgres) docker run -d --name vb-postgres --network host -v /tmp:/tmp -e POSTGRES_PASSWORD=postgres postgres:17 -c summarize_wal=on -c wal_level=replica -c max_wal_senders=4 ;;
      mongodb) docker run -d --name vb-mongodb --network host -v /tmp:/tmp mongo:8.0 --replSet rs0 --bind_ip_all --port 27017 ;;
      mssql) docker run -d --name vb-mssql --network host -u 0:0 -v /tmp:/tmp -e ACCEPT_EULA=Y -e "MSSQL_SA_PASSWORD=$MSSQL_PW" mcr.microsoft.com/mssql/server:2022-latest ;;
      firebird) docker run -d --name vb-firebird --network host -v /tmp:/tmp -e FIREBIRD_ROOT_PASSWORD=masterkey firebirdsql/firebird:5 ;;
      redis) docker run -d --name vb-redis --network host redis:7 --port 6379 --save '' ;;
      valkey) docker run -d --name vb-valkey --network host valkey/valkey:8 --port 6380 --save '' ;;
      *) echo "unknown engine $e" >&2; exit 1 ;;
    esac
  done
  for e in "${engines[@]}"; do
    case $e in
      mysql) wait_for mysql docker exec vb-mysql mysql -uroot -proot -h127.0.0.1 -P3306 -e 'SELECT 1'
        for t in mysql mysqldump; do wrap vb-mysql $t $t; done
        # The mysql:8.4 image has no mysqlbinlog: use the host's (GitHub runners ship MySQL 8.0 tools).
        if docker exec vb-mysql sh -c 'command -v mysqlbinlog' >/dev/null 2>&1; then wrap vb-mysql mysqlbinlog mysqlbinlog
        elif ! command -v mysqlbinlog >/dev/null; then sudo apt-get install -y -qq mysql-server-core-8.0 >/dev/null; fi ;;
      mariadb) wait_for mariadb docker exec vb-mariadb mariadb -uroot -proot -h127.0.0.1 -P3307 -e 'SELECT 1'
        for t in mariadb mariadb-dump mariadb-binlog; do wrap vb-mariadb $t $t; done ;;
      postgres) wait_for postgres docker exec -e PGPASSWORD=postgres vb-postgres psql -h 127.0.0.1 -U postgres -c 'SELECT 1'
        for t in psql pg_dump pg_restore pg_basebackup pg_combinebackup; do wrap vb-postgres $t $t; done ;;
      mongodb) wait_for mongodb docker exec vb-mongodb mongosh --quiet --eval 'db.runCommand({ping:1})'
        docker exec vb-mongodb mongosh --quiet --eval "try { rs.status() } catch (e) { rs.initiate({_id: 'rs0', members: [{_id: 0, host: '127.0.0.1:27017'}]}) }"
        wait_for mongodb docker exec vb-mongodb mongosh --quiet --eval 'if (!db.hello().isWritablePrimary) quit(1)'
        for t in mongosh mongodump mongorestore; do wrap vb-mongodb $t $t; done ;;
      mssql) wait_for mssql docker exec vb-mssql /opt/mssql-tools18/bin/sqlcmd -S 127.0.0.1 -U sa -P "$MSSQL_PW" -C -Q 'SELECT 1'
        wrap vb-mssql sqlcmd /opt/mssql-tools18/bin/sqlcmd ;;
      firebird) wait_for firebird bash -c '</dev/tcp/127.0.0.1/3050'; sleep 3
        wrap vb-firebird gbak /opt/firebird/bin/gbak; wrap vb-firebird isql-fb /opt/firebird/bin/isql; wrap vb-firebird isql /opt/firebird/bin/isql ;;
      redis) wait_for redis docker exec vb-redis redis-cli -p 6379 PING; wrap vb-redis redis-cli redis-cli ;;
      valkey) wait_for valkey docker exec vb-valkey valkey-cli -p 6380 PING; wrap vb-valkey valkey-cli valkey-cli ;;
    esac
  done
  echo "Wrappers in $WRAP: $(ls "$WRAP" | tr '\n' ' ')"
}

down() { docker rm -f $(printf 'vb-%s ' "${ALL[@]}") vb-pgcheck >/dev/null 2>&1 || true; }

cmd=${1:-up}; shift || true
"$cmd" "$@"
