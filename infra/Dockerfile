# syntax=docker/dockerfile:1
# RADAR — production image (Stage 9, FINAL READINESS).
#
# ONE multi-stage Dockerfile with three runtime targets (api, worker, web),
# selected by docker-compose.prod.yml via `target:`. Why one file instead of
# the three per-app Dockerfiles from Phase 2 (kept for the dev compose):
# the install + workspace build graph is identical for api and worker, so a
# shared build stage cannot drift between them, and the deploy tag/GIT_SHA
# handling lives in exactly one place.
#
#   docker build -f infra/Dockerfile --target api    --build-arg GIT_SHA=$(git rev-parse HEAD) .
#   docker build -f infra/Dockerfile --target worker --build-arg GIT_SHA=$(git rev-parse HEAD) .
#   docker build -f infra/Dockerfile --target web    --build-arg GIT_SHA=$(git rev-parse HEAD) .
#
# NOT runtime-verified on the build VM (no Docker there) — see
# docs/FINAL_READINESS.md. Static checks: infra/check-deploy.py.
FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /app
ARG GIT_SHA=dev
ENV VITE_GIT_COMMIT=$GIT_SHA
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm install --frozen-lockfile
RUN pnpm -r --if-present build

# --- API -----------------------------------------------------------------
FROM node:24-alpine AS api
RUN corepack enable
WORKDIR /app
ARG GIT_SHA=dev
ENV NODE_ENV=production GIT_SHA=$GIT_SHA
COPY --from=build /app /app
# Migrations run as a separate deploy step (infra/migrate.sh / db:migrate),
# never implicitly at container start in production.
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/index.js"]

# --- Worker ---------------------------------------------------------------
FROM node:24-alpine AS worker
RUN corepack enable
WORKDIR /app
ARG GIT_SHA=dev
ENV NODE_ENV=production GIT_SHA=$GIT_SHA
COPY --from=build /app /app
WORKDIR /app/apps/worker
CMD ["node", "dist/index.js"]

# --- Web (static PWA behind nginx) ----------------------------------------
FROM nginx:alpine AS web
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY infra/nginx-web.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
