# Cloud backup runner image (docs/engineering/cloud-backup.md). Build context: repository root.
#   docker build -f scripts/cloud-backup/Dockerfile -t <region>-docker.pkg.dev/<project>/<repo>/cd1-backup:<git-sha> .
# Contains NO secrets: Secret Manager injects them as environment variables at execution time.
FROM node:22-bookworm-slim

# PostgreSQL 17 client from PGDG (pg_dump must be >= the server major; check `pg-backup.js server-version`).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Only what the backup tools need: @netlify/blobs and its guards. No Prisma, no functions bundle.
RUN npm init -y >/dev/null && npm install --omit=dev --no-audit --no-fund @netlify/blobs@10.7.9 && npm cache clean --force
COPY scripts/blob-backup.js scripts/pg-backup.js scripts/
COPY scripts/lib/blob-backup-core.js scripts/lib/pg-click-id-scrub.js scripts/lib/
COPY scripts/cloud-backup/runner.js scripts/cloud-backup/
COPY scripts/cloud-backup/lib/ scripts/cloud-backup/lib/
COPY netlify/lib/guarded-blobs.js netlify/lib/runtime-isolation.js netlify/lib/

USER node
ENV NODE_ENV=production CD1_PG_BIN=/usr/lib/postgresql/17/bin
ENTRYPOINT ["node", "scripts/cloud-backup/runner.js"]
