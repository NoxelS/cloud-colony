FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS base
WORKDIR /app
# Patch OS-level CVEs (libpam, zlib, zstd) before the runtime stage is built. The upgrade is
# intentionally unpinned: it tracks current Debian security updates, so a rebuild can drift from
# an earlier build. Releases therefore promote the digest that was actually scanned, not a tag.
RUN apt-get update \
    && apt-get upgrade --yes \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build
# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.15.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "pnpm@${PNPM_VERSION}" \
    && pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src/runtime ./src/runtime
COPY src/agents/colonist ./src/agents/colonist
RUN pnpm build && pnpm prune --prod

FROM base AS agent-base
# Package managers are build tools; the runtime executes compiled JavaScript.
RUN dpkg --purge apt libapt-pkg6.0 \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg
# OpenShell's Docker driver requires the workload's working directory to be writable by the
# sandbox user. /app stays root-owned and read-only; /sandbox is the only writable image path.
RUN mkdir -p /sandbox && chown 1000:1000 /sandbox
ENV NODE_ENV=production
USER 1000:1000
WORKDIR /sandbox

FROM agent-base AS runtime
ARG VCS_REF=unknown
LABEL org.opencontainers.image.title="cloud-colony colonist" \
    org.opencontainers.image.description="Config-driven A2A colonist runtime using pi-durable and LiteLLM" \
    org.opencontainers.image.source="https://github.com/NoxelS/cloud-colony" \
    org.opencontainers.image.revision="${VCS_REF}"
COPY --from=build /app/dist/runtime /app/dist/runtime
COPY --from=build /app/dist/agents/colonist /app/dist/agents/colonist
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/package.json /app/package.json
EXPOSE 8080
CMD ["/usr/local/bin/node", "/app/dist/agents/colonist/index.js"]
