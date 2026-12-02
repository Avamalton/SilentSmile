# Multi-stage production Dockerfile for SilentSmile Exchange (Single-ECS Isolated Services)
FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server-dist.mjs ./server-dist.mjs
COPY --from=builder /app/server.ts ./server.ts

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000 3001 3002 3003 3004
CMD ["node", "server.ts"]
