FROM node:20-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/ ./packages/

RUN npm ci
RUN npm run build

RUN mkdir -p packages/cli/dist && \
    cd packages/cli && \
    npm pack --pack-destination ./dist

FROM node:20-slim AS runner

WORKDIR /app

COPY --from=builder --chown=node:node /app/packages/cli/dist/google-gemini-cli-*.tgz /tmp/gemini-cli.tgz
RUN npm install -g /tmp/gemini-cli.tgz && \
    rm -f /tmp/gemini-cli.tgz && \
    npm cache clean --force

COPY --chown=node:node server.mjs ./server.mjs

USER node

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.mjs"]
