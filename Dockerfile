FROM node:20-bookworm-slim AS dependencies
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS build
COPY . .
RUN npm run build:web && npm prune --omit=dev \
    && test ! -d node_modules/electron

FROM node:20-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends 7zip ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production APP_MODE=web DATA_DIR=/data LIBRARY_DIR=/library \
    METADATA_PATH=/metadata/metadata.sqlite QUARANTINE_DIR=/quarantine \
    SEVEN_ZIP_PATH=/usr/bin/7zz READ_ONLY=false ENABLE_LANRARAGI_COMPAT=false LIBRARY_KEY=default HOST=0.0.0.0 PORT=8080
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/fileLoader ./fileLoader
COPY --from=build /app/public ./public
COPY --from=build /app/modules ./modules
COPY --from=build /app/server ./server
COPY --from=build /app/scripts ./scripts
RUN mkdir -p /data /library /metadata /quarantine
VOLUME ["/data", "/library", "/metadata", "/quarantine"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "scripts/healthcheck.cjs"]
CMD ["node", "server/index.js"]
