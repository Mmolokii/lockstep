# syntax=docker/dockerfile:1
# The sync server's production image (#47). Build from the repository root:
#   docker build -f apps/sync/Dockerfile -t lockstep-sync .
# `pnpm check:image` builds it, runs it and checks what's promised below.

# Pinned by digest so a rebuild gives the same base; Dependabot moves the pin.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /repo
RUN corepack enable
# Manifests first: the install layer is reused until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/sync/package.json apps/sync/
COPY packages/db/package.json packages/db/
COPY packages/protocol/package.json packages/protocol/
RUN pnpm install --frozen-lockfile --filter @lockstep/sync...
COPY packages/db packages/db
COPY packages/protocol packages/protocol
COPY apps/sync apps/sync
RUN pnpm --filter @lockstep/sync build

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
# The bundle holds every dependency (ws, yjs, pg), so the image has no node_modules.
# Files stay owned by root: the server can read its code but never change it.
COPY --from=build /repo/apps/sync/dist/main.js /repo/apps/sync/dist/main.js.map ./
# Inside a container, loopback is reachable by nothing else. What the outside
# can reach is decided by the ports you publish: never publish 9464 (metrics).
ENV NODE_ENV=production SYNC_HOST=0.0.0.0 SYNC_METRICS_HOST=0.0.0.0
EXPOSE 4444 9464
# Numeric, so platforms that require a non-root UID can check it.
USER 1000:1000
# Exec form: node is PID 1 and gets SIGTERM itself, which starts the drain (#38).
CMD ["node", "--enable-source-maps", "main.js"]
