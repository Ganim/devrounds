# The control plane image (P6-T11). Build from the repository root:
#   docker build -f docker/control-plane.Dockerfile -t devrounds-control-plane:local .
# Never published from a lane; the release flow tags and pushes it.

FROM node:24-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY control-plane/package.json control-plane/
COPY web/package.json web/
# Dev dependencies too: the web build needs esbuild.
RUN CI=true pnpm install --frozen-lockfile --config.enable-global-virtual-store=false
COPY control-plane control-plane
COPY web web
RUN pnpm -F web build

FROM node:24-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY control-plane/package.json control-plane/
COPY web/package.json web/
RUN CI=true pnpm install --frozen-lockfile --prod --filter control-plane --config.enable-global-virtual-store=false \
  && pnpm store prune
COPY control-plane control-plane
COPY --from=build /app/web/dist web/dist
# Config comes from DEVROUNDS_* variables (config.ts); the container listens on all interfaces because the TLS proxy
# reaches it over the docker network, and its port is never published. DEVROUNDS_TRUST_PROXY must name the proxy's
# exact address on that network.
ENV DEVROUNDS_HOST=0.0.0.0 DEVROUNDS_PORT=4992 NODE_ENV=production
USER node
EXPOSE 4992
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:4992/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "control-plane/src/main.ts", "serve"]
