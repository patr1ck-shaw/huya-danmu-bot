# Keep the base image reproducible; update this digest deliberately with the Node 22 release.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
FROM ${NODE_IMAGE}

ARG BUILD_REVISION=unknown
WORKDIR /app

ENV NODE_ENV=production \
    BUILD_REVISION=${BUILD_REVISION} \
    HUYA_HEARTBEAT_FILE=/tmp/huya-bot/heartbeat

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Cookie 通过环境变量传入，不进入镜像；本地测试不参与镜像运行。
COPY --chown=node:node . .
RUN mkdir -p /app/logs && chown -R node:node /app

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 CMD ["node", "healthcheck.js"]

CMD ["node", "start.js"]
