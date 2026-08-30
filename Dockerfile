# syntax=docker/dockerfile:1

# ── Build stage: compile TypeScript → dist/ ──────────────────────────────────
FROM node:20-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── Runtime stage: production deps + compiled output only ────────────────────
FROM node:20-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
# Koyeb injects PORT; this default matches the port the service exposes.
ENV PORT=8000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

USER node
EXPOSE 8000
CMD ["node", "dist/server.js"]
