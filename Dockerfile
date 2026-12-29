FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Cookie 通过环境变量传入，不进入镜像。
COPY --chown=node:node . .
RUN mkdir -p /app/logs && chown -R node:node /app

USER node

CMD ["node", "start.js"]
