# Use the official pre-built OpenClaw image from GHCR.
# Override with --build-arg OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:some-tag
ARG OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:main-slim

FROM ${OPENCLAW_IMAGE} AS openclaw

# Runtime image
FROM node:22-bookworm-slim

ENV NODE_ENV=production

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates tini python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.23.0 --activate

# Persist user-installed tools on the Fly volume at /data
ENV NPM_CONFIG_PREFIX=/data/npm
ENV NPM_CONFIG_CACHE=/data/npm-cache
ENV PNPM_HOME=/data/pnpm
ENV PNPM_STORE_DIR=/data/pnpm-store
ENV PATH="/data/npm/bin:/data/pnpm:${PATH}"

WORKDIR /wrapper

# Install wrapper dependencies
COPY wrapper/package.json wrapper/package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

# Copy pre-built OpenClaw from official image (/app is its WORKDIR)
COPY --from=openclaw /app /openclaw

# Create openclaw CLI shim pointing to the correct entry
RUN printf '%s\n' '#!/usr/bin/env bash' 'exec node /openclaw/openclaw.mjs "$@"' > /usr/local/bin/openclaw \
 && chmod +x /usr/local/bin/openclaw

# Copy wrapper source
COPY wrapper/src ./src

RUN mkdir -p /data

ENV OPENCLAW_STATE_DIR=/data
ENV OPENCLAW_ENTRY=/openclaw/openclaw.mjs

EXPOSE 3000

ENTRYPOINT ["tini", "--"]
CMD ["node", "src/server.js"]
