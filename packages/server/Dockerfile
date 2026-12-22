# The shard image for Azure Container Apps. scripts/deploy.mjs builds it with `az acr build` from a
# temporary context holding only the bundle: server.cjs, verifyWorker.cjs and, when downloaded,
# ip-country.mmdb (absent means every country is recorded as unknown). Keep the Node major in step
# with root `engines`, @types/node and the esbuild target in build.mjs.
FROM node:24-slim
ENV NODE_ENV=production \
    PORT=8080 \
    COUNTRY_DB=/app/ip-country.mmdb
WORKDIR /app
COPY . .
USER node
EXPOSE 8080
# main.ts handles SIGTERM itself (lease release, then an explicit exit), so node can run as PID 1.
CMD ["node", "server.cjs"]
