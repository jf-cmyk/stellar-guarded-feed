# The demo server (web/server.mjs): the page, its three buttons and a publisher.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY feeds.json ./
COPY deployments deployments
COPY scripts scripts
COPY web web
USER node
CMD ["node", "web/server.mjs"]
