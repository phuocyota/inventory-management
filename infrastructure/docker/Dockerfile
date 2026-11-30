# syntax=docker/dockerfile:1.7
# Image duy nhất cho inventory-service; vai trò chọn bằng lệnh/ENV:
#   api     : node apps/inventory-service/dist/main.js         (ROLE=api)
#   worker  : node apps/inventory-service/dist/main.js         (ROLE=worker)
#   migrate : node apps/inventory-service/dist/migrate.js
#   admin   : node apps/inventory-service/dist/cli.js <command>
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/inventory-contracts/package.json packages/inventory-contracts/
COPY packages/inventory-core/package.json packages/inventory-core/
# SDK không chạy trong image, nhưng là workspace trong package-lock ⇒ npm ci cần package.json của nó
COPY packages/inventory-server-sdk/package.json packages/inventory-server-sdk/
COPY apps/inventory-service/package.json apps/inventory-service/
RUN npm ci --no-audit --no-fund
COPY packages packages
COPY apps/inventory-service apps/inventory-service
RUN npx tsc -b packages/inventory-contracts packages/inventory-core apps/inventory-service

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/inventory-contracts/package.json packages/inventory-contracts/
COPY packages/inventory-core/package.json packages/inventory-core/
COPY packages/inventory-server-sdk/package.json packages/inventory-server-sdk/
COPY apps/inventory-service/package.json apps/inventory-service/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3100 \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages/inventory-contracts/package.json packages/inventory-contracts/
COPY packages/inventory-core/package.json packages/inventory-core/
COPY apps/inventory-service/package.json apps/inventory-service/
COPY --from=build /app/packages/inventory-contracts/dist packages/inventory-contracts/dist
COPY --from=build /app/packages/inventory-core/dist packages/inventory-core/dist
COPY --from=build /app/apps/inventory-service/dist apps/inventory-service/dist
COPY migrations migrations
USER node
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/inventory-service/dist/main.js"]
