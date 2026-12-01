FROM --platform=$BUILDPLATFORM node:22.22.2-bookworm-slim
ARG TARGETARCH
ARG SHAKA_PACKAGER_VERSION=3.9.3
ENV NODE_ENV=production
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl ffmpeg; \
    rm -rf /var/lib/apt/lists/*; \
    case "$TARGETARCH" in \
      amd64) asset=packager-linux-x64; sha=7a3cf35ad146fd7810b4ededab363c8a3e6121d1b2c8391f53863126186f9ee6 ;; \
      arm64) asset=packager-linux-arm64; sha=d3a50cecc139b54435be1bbbfba5c0ea822d9e1e7edc3531f7821fba65ceebb0 ;; \
      *) echo "Unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --retry 3 --retry-delay 2 "https://github.com/shaka-project/shaka-packager/releases/download/v${SHAKA_PACKAGER_VERSION}/${asset}" -o /usr/local/bin/packager; \
    echo "${sha}  /usr/local/bin/packager" | sha256sum --check --status; \
    chmod 0755 /usr/local/bin/packager
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node workers/transcoder/transcode.mjs ./transcode.mjs
COPY --chown=node:node workers/transcoder/renditions.mjs ./renditions.mjs
USER node
CMD ["node", "transcode.mjs"]
