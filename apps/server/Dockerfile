# apitest sync server. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t apitest-server .
# or let deploy/docker-compose.yml build it.

FROM node:22-alpine AS build
WORKDIR /app
# Every workspace's package.json, so `npm ci` matches the lock file. Only core and
# the server are installed; --ignore-scripts skips the desktop app's Electron download.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY apps/server/package.json apps/server/
COPY apps/desktop/package.json apps/desktop/
RUN npm ci --ignore-scripts -w @apitest/core -w @apitest/server --include-workspace-root
COPY packages/core packages/core
COPY apps/server apps/server
RUN npx tsc -b apps/server

FROM node:22-alpine AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY apps/server/package.json apps/server/
COPY apps/desktop/package.json apps/desktop/
RUN npm ci --omit=dev --ignore-scripts -w @apitest/core -w @apitest/server && npm cache clean --force
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/apps/server/dist apps/server/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "apps/server/dist/index.js"]
