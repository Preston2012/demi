# --- Build stage ---
# S102: pinned to a digest, and the toolchain is installed rather than hoped for.
#
# WHAT BROKE. `FROM node:22-slim` is a floating tag. The builder stage ran a bare
# `npm ci` with no build toolchain, so it depended entirely on `prebuild-install`
# finding a prebuilt binary for better-sqlite3-multiple-ciphers. On 2026-08-25
# the tag moved to node v22.23.2, no prebuild matched the new ABI, npm fell back
# to `node-gyp rebuild`, and this stage has no python3, make or g++. The
# PRODUCTION stage below has installed exactly those three since PR #132; the
# builder never did and got away with it for as long as a prebuild happened to
# exist. A PR that built green an hour earlier from the same base commit failed
# on the next run with no diff between them, which is what an unpinned base image
# looks like from the inside.
#
# BOTH FIXES, because they answer different questions. The digest makes the
# build reproducible: the same commit produces the same image next month, and a
# base-image change becomes a reviewable diff rather than a surprise. The
# toolchain makes it survivable: the next deliberate digest bump cannot fail this
# way, whatever prebuilds exist that day. Either alone leaves the other hole.
#
# To bump: pull the tag, read the digest, change both FROM lines together, and
# let CI build it. They are pinned to the same digest on purpose, since a builder
# and a production stage on different node versions is a native-ABI mismatch
# waiting for a rebuild to expose it.
FROM node:22-slim@sha256:e9bff3a454208b46a1f96da92878cc7f56a2a41ceac2216825be3177736896b5 AS builder

WORKDIR /app

# The native modules need a compiler when no prebuilt binary matches the node
# ABI. Installed here for the same reason the production stage installs it: a
# build that only works when someone else has published a binary is not a build.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.json ./
# S96: npm runs the `prepare` lifecycle during `npm ci`, and prepare is
# `node scripts/install-hooks.mjs`. Without this line the file is not in the
# build context yet and `npm ci` dies with Cannot find module. It broke on the
# commit that replaced husky with the installer, stayed broken for eight
# commits, and nothing noticed because CI never built the image. The script
# itself handles a context with no .git: it prints that hooks were not wired and
# exits 0, which is exactly what a Docker build should see.
COPY scripts/install-hooks.mjs scripts/install-hooks.mjs
RUN npm ci

COPY src/ src/
RUN npm run build

# --- Production stage ---
FROM node:22-slim@sha256:e9bff3a454208b46a1f96da92878cc7f56a2a41ceac2216825be3177736896b5 AS production

WORKDIR /app

# Non-root user
RUN groupadd -r demiurge && useradd -r -g demiurge -m demiurge

COPY package.json package-lock.json ./
ENV HUSKY=0
RUN apt-get update && apt-get install -y python3 make g++ && npm ci --omit=dev --ignore-scripts && npm rebuild better-sqlite3 && npm rebuild better-sqlite3-multiple-ciphers && npm rebuild sharp && npm cache clean --force

COPY --from=builder /app/dist/ dist/
COPY .env.example .env.example

# models/ is NOT baked into the image. Mount via docker-compose volume
# or place the ONNX model in the container at /app/models/ manually.
# Without a model, Demiurge falls back to lexical-only search.

# Data directory (persisted via volume)
RUN mkdir -p /app/data /app/backups && chown -R demiurge:demiurge /app/data /app/backups

USER demiurge

ENV NODE_ENV=production

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/api/v1/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
