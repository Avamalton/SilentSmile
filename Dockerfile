# Multi-stage production Dockerfile for SilentSmile Exchange (Single-ECS Isolated Services)
FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm install --legacy-peer-deps

COPY . .
RUN npm run build && npx esbuild src/server/db/pg/cli.ts --bundle --platform=node --format=esm --packages=external --outfile=db-cli-dist.mjs

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm install --legacy-peer-deps --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server-dist.mjs ./server-dist.mjs
COPY --from=builder /app/db-cli-dist.mjs ./db-cli-dist.mjs
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/src/server/db/pg/sql ./src/server/db/pg/sql

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000 3001 3002 3003 3004
CMD ["node", "server.ts"]
