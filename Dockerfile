FROM node:24-alpine AS dependencies

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
# The bundled Bitwarden CLI is a separate project with its own lockfile, so its
# dependency tree is locked too instead of being resolved at build time.
COPY docker/bw-cli/package.json docker/bw-cli/pnpm-lock.yaml docker/bw-cli/pnpm-workspace.yaml ./bw-cli/

# Corepack installs the exact pnpm version and hash pinned in package.json's packageManager field.
RUN corepack enable

RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --dir bw-cli install --frozen-lockfile --ignore-scripts

FROM dependencies AS builder

WORKDIR /app

COPY . .

RUN pnpm run build

FROM gcr.io/distroless/nodejs24-debian13:nonroot AS release

WORKDIR /app
USER nonroot

COPY --from=builder /app/dist ./dist
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/bw-cli/node_modules ./bw-cli/node_modules
COPY package.json ./

# The image has no shell to run the node_modules/.bin shim, so point the server
# at the bundled CLI's JS entry point, which it runs with the current Node.
ENV BW_CLI_PATH=/app/bw-cli/node_modules/@bitwarden/cli/build/bw.js

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD export BW_SESSION="dummy" && echo '{ "jsonrpc": "2.0", "id": "123", "method": "ping" }' | \
    ./dist/index.js | grep -q '"result": {}' || exit 1

CMD ["dist/index.js"]
