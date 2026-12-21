# Imagen del MCP de BookStack para Open WebUI (modo HTTP + token Bearer).
# Construir (con Internet):   docker build --no-cache -t mcp-bookstack:<versión> .
#   --no-cache es necesario: si no, Docker reutiliza un «apk upgrade» antiguo y la imagen sale con CVE ya corregidos.
# Llevar sin Internet:        docker save mcp-bookstack:<versión> | gzip > mcp-bookstack-<versión>.tar.gz
# Cargar en destino:          docker load -i mcp-bookstack-<versión>.tar.gz
# Base fijada por digest (reproducible y auditable). Para actualizarla: docker pull node:22-alpine y cambiar el digest.

# 1) Construcción: npm solo existe aquí, para instalar las dependencias de producción.
FROM node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS construccion
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# 2) Ejecución: la misma base, sin npm/npx/corepack (no se usan en ejecución y arrastran CVE propios) y con parches del sistema.
FROM node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=construccion /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY LICENSE NOTICE.md ./
# Única carpeta escribible: caché de vectores (montar un volumen en /data). El resto, solo lectura.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=384 MCP_HOST=0.0.0.0 MCP_PORT=8765
USER node
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:${MCP_PORT}/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "src/cli.mjs", "--http"]
