# ---- Stage 1: Builder ----
FROM docker.io/library/node:22-bookworm-slim AS builder

WORKDIR /build

# Copy only package manifests first for better layer caching
COPY package*.json ./
COPY packages/cli/package*.json ./packages/cli/
COPY packages/core/package*.json ./packages/core/
COPY packages/vscode-ide-companion/package*.json ./packages/vscode-ide-companion/
COPY packages/vscode-ide-companion/scripts/ ./packages/vscode-ide-companion/scripts/
COPY packages/devtools/package*.json ./packages/devtools/
COPY packages/sdk/package*.json ./packages/sdk/
COPY packages/test-utils/package*.json ./packages/test-utils/
COPY packages/a2a-server/package*.json ./packages/a2a-server/

# Use npm ci for consistent, reliable builds (respects package-lock.json)
RUN HUSKY=0 npm ci --ignore-scripts

# Copy source files needed to build and bundle the CLI
COPY packages/ ./packages/
COPY docs/ ./docs/
COPY tsconfig*.json ./
COPY eslint.config.js ./
COPY scripts/ ./scripts/
COPY esbuild.config.js ./

# Pass git commit hash as build arg instead of copying entire .git directory
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT

# Build core + self-contained CLI bundle and stage the runtime package directory
RUN HUSKY=0 npm run generate \
  && HUSKY=0 npm run build --workspace=@google/gemini-cli-core \
  && rm -rf bundle \
  && HUSKY=0 npm run bundle \
  && mkdir -p /app/gemini-cli \
  && cp -r bundle /app/gemini-cli/bundle \
  && chmod +x /app/gemini-cli/bundle/gemini.js \
  && node -e "const fs=require('node:fs'); const root=JSON.parse(fs.readFileSync('package.json','utf8')); const cli=JSON.parse(fs.readFileSync('packages/cli/package.json','utf8')); fs.writeFileSync('/app/gemini-cli/package.json', JSON.stringify({name:cli.name,version:cli.version,description:cli.description,license:cli.license,type:'module',bin:{gemini:'bundle/gemini.js'},config:cli.config||root.config}, null, 2));" \
  && if [ -d node_modules/@lydell ]; then \
       mkdir -p /app/gemini-cli/node_modules/@lydell; \
       for pkg in node_modules/@lydell/node-pty node_modules/@lydell/node-pty-linux-*; do \
         [ -d "$pkg" ] && cp -r "$pkg" /app/gemini-cli/node_modules/@lydell/; \
       done; \
     fi

# ---- Stage 2: Runtime Toolchain Prep ----
# Assemble /usr/local in a separate stage so the final image receives a clean
# single-layer copy with no overlaid base-image package-manager files.
FROM docker.io/library/node:22-bookworm-slim AS runtime-prep

# Global npm/npx are omitted from the default sandbox image to keep the runtime
# minimal; pass --build-arg INCLUDE_NPM=true to include them when building.
ARG INCLUDE_NPM=false

RUN rm -rf /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx \
  && if [ "$INCLUDE_NPM" = "true" ]; then \
       npm install -g npm@^11 --no-audit --no-fund \
       && mkdir -p /tmp/npm-deps \
       && npm install --prefix /tmp/npm-deps glob@14.0.6 minimatch@11.0.8 brace-expansion@5.0.12 @isaacs/nonrecursive-glob-match@1.1.0 tar@7.5.24 --no-save --no-audit --no-fund \
       && rm -rf /usr/local/lib/node_modules/npm/node_modules/glob /usr/local/lib/node_modules/npm/node_modules/minimatch /usr/local/lib/node_modules/npm/node_modules/brace-expansion /usr/local/lib/node_modules/npm/node_modules/@isaacs/nonrecursive-glob-match /usr/local/lib/node_modules/npm/node_modules/tar \
       && cp -r /tmp/npm-deps/node_modules/glob /usr/local/lib/node_modules/npm/node_modules/glob \
       && cp -r /tmp/npm-deps/node_modules/minimatch /usr/local/lib/node_modules/npm/node_modules/minimatch \
       && cp -r /tmp/npm-deps/node_modules/brace-expansion /usr/local/lib/node_modules/npm/node_modules/brace-expansion \
       && mkdir -p /usr/local/lib/node_modules/npm/node_modules/@isaacs \
       && cp -r /tmp/npm-deps/node_modules/@isaacs/nonrecursive-glob-match /usr/local/lib/node_modules/npm/node_modules/@isaacs/nonrecursive-glob-match \
       && cp -r /tmp/npm-deps/node_modules/tar /usr/local/lib/node_modules/npm/node_modules/tar \
       && rm -rf /tmp/npm-deps/node_modules/glob /tmp/npm-deps/node_modules/minimatch /tmp/npm-deps/node_modules/brace-expansion /tmp/npm-deps/node_modules/@isaacs/nonrecursive-glob-match /tmp/npm-deps/node_modules/tar \
       && for extra in /tmp/npm-deps/node_modules/* /tmp/npm-deps/node_modules/@*/*; do \
            [ -e "$extra" ] || continue; \
            rel="${extra#/tmp/npm-deps/node_modules/}"; \
            case "$rel" in @*/*) ;; @*) continue ;; esac; \
            if [ ! -e "/usr/local/lib/node_modules/npm/node_modules/$rel" ]; then \
              mkdir -p "$(dirname "/usr/local/lib/node_modules/npm/node_modules/$rel")"; \
              cp -r "$extra" "/usr/local/lib/node_modules/npm/node_modules/$rel"; \
            fi; \
          done \
       && rm -rf /tmp/npm-deps /root/.npm; \
     else \
       rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm; \
     fi

# ---- Stage 3: Runtime ----
FROM docker.io/library/debian:bookworm-slim

ARG SANDBOX_NAME="gemini-cli-sandbox"
ARG CLI_VERSION_ARG
ENV SANDBOX="$SANDBOX_NAME"
ENV CLI_VERSION=$CLI_VERSION_ARG

# Create the non-root node user matching the official Node.js image (uid/gid 1000)
RUN groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/bash --create-home node

# Install minimal runtime utilities and apply OS updates
RUN apt-get update && apt-get dist-upgrade -y && apt-get install -y --no-install-recommends \
  libatomic1 \
  libstdc++6 \
  python3 \
  make \
  g++ \
  man-db \
  curl \
  dnsutils \
  less \
  jq \
  bc \
  gh \
  git \
  unzip \
  rsync \
  ripgrep \
  procps \
  psmisc \
  lsof \
  socat \
  ca-certificates \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

# Copy the clean Node.js 22 toolchain assembled in Stage 2
COPY --from=runtime-prep /usr/local/ /usr/local/

# Set up global prefix and .gemini directory owned by non-root user node
RUN mkdir -p /usr/local/share/npm-global/bin /usr/local/share/npm-global/lib/node_modules/@google /home/node/.gemini \
  && chown -R node:node /usr/local/share/npm-global /home/node/.gemini
ENV NPM_CONFIG_PREFIX=/usr/local/share/npm-global
ENV PATH=$PATH:/usr/local/share/npm-global/bin

# Switch to non-root user node
USER node

# Install bundled gemini-cli from builder stage
COPY --from=builder --chown=node:node /app/gemini-cli /usr/local/share/npm-global/lib/node_modules/@google/gemini-cli
RUN ln -sf ../lib/node_modules/@google/gemini-cli/bundle/gemini.js /usr/local/share/npm-global/bin/gemini \
  && node -e "const fs=require('node:fs'); JSON.parse(fs.readFileSync('/usr/local/share/npm-global/lib/node_modules/@google/gemini-cli/package.json','utf8'));" \
  && gemini --version > /dev/null

# Default entrypoint when none specified
ENTRYPOINT ["/usr/local/share/npm-global/bin/gemini"]
