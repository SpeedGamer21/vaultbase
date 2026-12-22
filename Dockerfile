# Vaultbase: web app + queue worker + scheduler in one container, every database client bundled.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg unzip tar tini \
      openssh-client smbclient sqlite3 redis-tools mariadb-client mariadb-backup firebird3.0-utils libicu72; \
    # PostgreSQL clients (PGDG): pg_dump / pg_basebackup 16, 17, 18 — the newest matching one is picked per server
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    # MongoDB database tools + mongosh
    curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | gpg --dearmor -o /usr/share/keyrings/mongodb.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/mongodb.gpg] https://repo.mongodb.org/apt/debian bookworm/mongodb-org/8.0 main" > /etc/apt/sources.list.d/mongodb.list; \
    # Microsoft sqlcmd (mssql-tools18 + ODBC driver 18; amd64 and arm64)
    curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor -o /usr/share/keyrings/microsoft.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/microsoft.gpg] https://packages.microsoft.com/debian/12/prod bookworm main" > /etc/apt/sources.list.d/mssql.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client-16 postgresql-client-17 postgresql-client-18 mongodb-database-tools mongodb-mongosh; \
    ACCEPT_EULA=Y apt-get install -y --no-install-recommends msodbcsql18 mssql-tools18; \
    ln -s /opt/mssql-tools18/bin/sqlcmd /usr/local/bin/sqlcmd; \
    # pg_combinebackup ships with the server package; keep only the binary
    apt-get install -y --no-install-recommends postgresql-18 || true; \
    # sqlpackage (SQL Server .dacpac/.bacpac)
    if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
      curl -fsSL -o /tmp/sqlpackage.zip https://aka.ms/sqlpackage-linux; \
      mkdir -p /opt/sqlpackage; unzip -q /tmp/sqlpackage.zip -d /opt/sqlpackage; chmod +x /opt/sqlpackage/sqlpackage; \
      ln -s /opt/sqlpackage/sqlpackage /usr/local/bin/sqlpackage; rm /tmp/sqlpackage.zip; \
    fi; \
    ln -sf /usr/bin/isql-fb /usr/local/bin/isql-fb || true; \
    apt-get clean; rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data /backups && chown -R node:node /data /backups /app

ENV NODE_ENV=production DATA_DIR=/data PORT=2226 PG_BIN_DIRS=/usr/lib/postgresql/{v}/bin
EXPOSE 2226
VOLUME ["/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD curl -fs http://127.0.0.1:2226/health || exit 1
ENTRYPOINT ["tini", "--", "docker-entrypoint.sh"]
CMD ["server"]
