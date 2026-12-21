# Build the API (NestJS) with the full pnpm workspace, then ship a slim runtime.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
# Pick up Alpine security updates not yet baked into the pinned base digest.
RUN apk upgrade --no-cache
RUN corepack enable && corepack prepare pnpm@12.16.1 --activate
WORKDIR /repo

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/api/package.json ./apps/api/package.json
COPY apps/indexer/package.json ./apps/indexer/package.json
RUN pnpm install --frozen-lockfile --filter @wpay/api... --prod=false

FROM deps AS build
COPY apps/api ./apps/api
COPY apps/indexer ./apps/indexer
ARG DATABASE_URL="postgresql://build:build@localhost:5432/build"
ENV DATABASE_URL=$DATABASE_URL
RUN pnpm --filter @wpay/api... build
RUN pnpm prune --prod

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages ./packages
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY --from=build /repo/apps/api/package.json ./apps/api/package.json
COPY --from=build /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /repo/apps/indexer/dist ./apps/indexer/dist
COPY --from=build /repo/apps/indexer/package.json ./apps/indexer/package.json
COPY --from=build /repo/apps/indexer/node_modules ./apps/indexer/node_modules
WORKDIR /repo/apps/api
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
