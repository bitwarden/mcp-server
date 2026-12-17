FROM node:24-alpine AS dependencies

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./

# Corepack installs the exact pnpm version and hash pinned in package.json's packageManager field.
RUN corepack enable

RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm add --ignore-scripts @bitwarden/cli@2026.9.0

FROM dependencies AS builder

WORKDIR /app

COPY . .

RUN pnpm run build

FROM gcr.io/distroless/nodejs24-debian13:nonroot AS release

WORKDIR /app
USER nonroot

COPY --from=builder /app/dist ./dist
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD export BW_SESSION="dummy" && echo '{ "jsonrpc": "2.0", "id": "123", "method": "ping" }' | \
    ./dist/index.js | grep -q '"result": {}' || exit 1

CMD ["dist/index.js"]
