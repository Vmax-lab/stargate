# 官方镜像从 ECR Public 的 Docker 官方镜像库拉（与 Docker Hub 同一内容、同一 digest）：Docker Hub 对匿名拉取按 IP 限次，CI 共享出口常被 429。
FROM public.ecr.aws/docker/library/node:24-bookworm-slim AS client-builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
# .dockerignore admits only application inputs, fixed helpers, and build scripts.
COPY . .
ARG STARGATE_RELEASE_REVISION
RUN STARGATE_RELEASE_REVISION="$STARGATE_RELEASE_REVISION" npm run build && npm prune --omit=dev --ignore-scripts
RUN mkdir -p /runtime/build \
    && cp *.mjs package.json /runtime/ \
    && cp -R dist docs deploy accounts /runtime/ \
    && cp build/gpuctl.mjs /runtime/build/ \
    && if [ -d tasks ]; then cp -R tasks /runtime/; fi

FROM public.ecr.aws/docker/library/node:24-bookworm-slim
WORKDIR /app
COPY --from=client-builder --chown=root:root /runtime/ ./
COPY --from=client-builder --chown=root:root /app/node_modules ./node_modules
USER node
RUN node --input-type=module -e "await import('./portal-server.mjs')"
RUN test -s dist/vendor/xterm.js && test -s dist/vendor/xterm.css \
    && test -s dist/vendor/addon-fit.js \
    && test -s dist/vendor/XTERM-LICENSE && test -s dist/vendor/ADDON-FIT-LICENSE
EXPOSE 8080
CMD ["node", "portal-server.mjs"]
