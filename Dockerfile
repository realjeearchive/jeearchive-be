# =================================================================
# One image for the API and the worker (step 6.3). The start command picks
# the role:
#   API     node dist/server.js          (default CMD)
#   worker  node dist/worker/index.js    (WORKERS=... picks jobs)
# The old `npm run start:prod:worker:*` start commands also still work.
# =================================================================

# ---- build: compile TypeScript, generate the Prisma client ----
FROM node:22-alpine AS build
WORKDIR /app

# Dependencies first, so this layer is cached until the lockfile changes.
COPY package.json package-lock.json ./
RUN npm ci

COPY prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
# prisma.config.ts needs a URL to load; nothing connects during the build.
RUN DATABASE_URL="mysql://build:build@localhost:3306/build" npm run build \
 && npm prune --omit=dev

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma.config.ts ./

# Don't run as root.
USER node

EXPOSE 10000
# Liveness for `docker run` / compose (Railway uses its own health check
# path setting). Set HEALTHCHECK_PORT when the process listens elsewhere.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${HEALTHCHECK_PORT:-${WORKER_PORT:-${PORT:-10000}}}/health" || exit 1

CMD ["node", "dist/server.js"]
