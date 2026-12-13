ARG NODE_VERSION=24.22.3
FROM node:${NODE_VERSION}-bookworm-slim AS builder

RUN corepack enable

WORKDIR /app

# Copy workspace root files
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./

# Copy package manifests
COPY packages/sync-core/package.json packages/sync-core/
COPY packages/runtime-form/package.json packages/runtime-form/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/

# Install dependencies (skip Electron binary download — not needed for web)
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY patches/ patches/
# @botiverse/raft-message-sync-core is not on npm; its tarball is vendored (vendor/README.md).
COPY vendor/ vendor/
RUN pnpm install --frozen-lockfile

# Copy source
COPY packages/sync-core/ packages/sync-core/
COPY packages/runtime-form/ packages/runtime-form/
COPY packages/shared/ packages/shared/
COPY packages/visual-testing/shared/ packages/visual-testing/shared/
COPY packages/web/ packages/web/

# Build web app — VITE_* values are baked in at build time
ARG VITE_API_URL
ARG VITE_COMMIT_SHA=""
ARG VITE_BUILD_AT=""
ARG VITE_RELEASE_BRANCH=""
ARG VITE_FRONTEND_RELEASE_ID=""
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_COMMIT_SHA=$VITE_COMMIT_SHA
ENV VITE_BUILD_AT=$VITE_BUILD_AT
ENV VITE_RELEASE_BRANCH=$VITE_RELEASE_BRANCH
ENV VITE_FRONTEND_RELEASE_ID=$VITE_FRONTEND_RELEASE_ID
RUN pnpm --filter @botiverse/raft-web run build

# --- Production stage: nginx ---
# Pinned: 1.31.9 fixes the NGINX2Root CVEs. Raise it on purpose, never below.
FROM nginx:1.31.9-alpine

# Copy built assets
COPY --from=builder /app/packages/web/dist /usr/share/nginx/html

# Pin nginx to the same content-derived strong ETag contract as Pages.
RUN test -f /usr/share/nginx/html/desktop-manifest.json \
    && manifest_sha="$(sha256sum /usr/share/nginx/html/desktop-manifest.json | cut -d' ' -f1)" \
    && printf 'add_header ETag "\\"sha256-%s\\"" always;\n' "$manifest_sha" \
      > /etc/nginx/desktop-manifest-etag.conf

# Copy nginx config
COPY packages/web/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
