FROM node:22.19.0-bookworm-slim AS toolchain
WORKDIR /opt/relaydesk
RUN npm install --global pnpm@10.34.9

FROM toolchain AS manifests
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/config/package.json ./packages/config/package.json
COPY packages/continuity/package.json ./packages/continuity/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json

FROM manifests AS build-deps
RUN --mount=type=cache,target=/opt/relaydesk/.pnpm-store pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages

FROM build-deps AS api-build
RUN pnpm --filter @relaydesk/api... --if-present run build

FROM api-build AS api-integration
COPY db/migrations ./db/migrations
COPY db/seeds ./db/seeds
CMD ["pnpm", "--filter", "@relaydesk/api", "test:db"]

FROM build-deps AS web-build
RUN pnpm --filter @relaydesk/web... --if-present run build

FROM manifests AS api-deps
RUN --mount=type=cache,target=/opt/relaydesk/.pnpm-store pnpm --filter @relaydesk/api... install --prod --frozen-lockfile

FROM node:22.19.0-bookworm-slim AS api
WORKDIR /opt/relaydesk
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=api-deps /opt/relaydesk/node_modules ./node_modules
COPY --from=api-deps /opt/relaydesk/apps/api/package.json ./apps/api/package.json
COPY --from=api-deps /opt/relaydesk/apps/api/node_modules ./apps/api/node_modules
COPY --from=api-deps /opt/relaydesk/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=api-deps /opt/relaydesk/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=api-build /opt/relaydesk/apps/api/dist ./apps/api/dist
COPY --from=api-build /opt/relaydesk/packages/contracts/dist ./packages/contracts/dist
COPY db/migrations ./db/migrations
COPY db/seeds ./db/seeds
RUN install -d -o node -g node -m 0700 /var/lib/relaydesk/signing
USER node
CMD ["node", "apps/api/dist/server.js"]

FROM nginxinc/nginx-unprivileged:1.28.0-alpine AS ingress
COPY --from=web-build /opt/relaydesk/apps/web/dist/ /usr/share/nginx/html/
COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY infra/nginx/api-proxy.conf /etc/nginx/api-proxy.conf
