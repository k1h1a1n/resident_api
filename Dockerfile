#
# Nestora API image. Build context: the api folder.
#
#   target "runtime" (default)  the API itself: compiled JS + production dependencies, runs as "node"
#   target "build"              the full toolchain: Prisma CLI, tsx and sources, for migrations and seeding
#
# deploy/docker-compose.yml builds both; see deploy/README.md.
#
# Amazon RDS requires SSL, and node-postgres verifies the server certificate (sslmode=require acts as
# verify-full), so both images trust the RDS certificate authorities via NODE_EXTRA_CA_CERTS.

ARG NODE_VERSION=24
ARG RDS_CA_URL=https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

# ── Build: all dependencies, Prisma client, compiled API ──────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG RDS_CA_URL
WORKDIR /app
# Prisma's migration engine links against OpenSSL.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ADD ${RDS_CA_URL} /etc/ssl/certs/rds-global-bundle.pem
RUN chmod 644 /etc/ssl/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
# src/shared is already in the context, so the shared-code check (npm run build's prebuild) isn't needed.
RUN npx prisma generate && npx nest build

# ── Production dependencies only ──────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app
COPY --from=build /etc/ssl/certs/rds-global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
ENV PORT=3000 \
    UPLOAD_DIR=/app/uploads \
    LOG_PRETTY=false \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# Uploaded files live here; mount a volume on it so they survive new images.
RUN mkdir -p /app/uploads && chown node:node /app/uploads
USER node

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
