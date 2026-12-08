# Ecohomely API — Cloud Run image. plan.md §9 ("API cold start < 400 ms").
#
# Multi-stage: the build stage carries pnpm, TypeScript and every devDependency;
# the runtime stage carries none of them. A smaller image is not cosmetic here —
# Cloud Run pulls it on every cold start, and that pull is on the latency path.

# ---------- build ----------
FROM node:22-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate

WORKDIR /repo

# Manifests first, so a source-only change reuses the cached install layer.
COPY pnpm-workspace.yaml package.json ./
COPY packages/core/package.json        packages/core/
COPY packages/contracts/package.json   packages/contracts/
COPY packages/config/package.json      packages/config/
# Needed to resolve the install even though @eco/testing is a devDependency —
# the runtime stage drops it, so the shipped image carries no test code.
COPY packages/testing/package.json     packages/testing/
COPY services/api/package.json         services/api/

RUN pnpm install --frozen-lockfile=false

COPY tsconfig.base.json ./
COPY packages      packages
COPY services/api  services/api

RUN pnpm -r run build

# Re-resolve with dev dependencies removed, so only runtime deps are copied on.
RUN pnpm --filter @eco/api --prod deploy /out/api

# ---------- runtime ----------
FROM node:22-slim AS runtime

ENV NODE_ENV=production
# Cloud Run supplies PORT; this default keeps `docker run` usable locally.
ENV PORT=8080

# Never run as root. A container escape is far less interesting from a user
# with no privileges.
USER node
WORKDIR /app

COPY --from=build --chown=node:node /out/api ./

EXPOSE 8080

# No shell form: node becomes PID 1 and receives SIGTERM directly, which is
# what the graceful shutdown in server.ts depends on. Wrapped in a shell, the
# signal goes to the shell and in-flight requests get cut off.
CMD ["node", "dist/server.js"]
