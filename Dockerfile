FROM node:22-alpine AS builder
WORKDIR /app

# Required for git-URL dependencies (e.g. github:redbricksoftware/eval-svc-sdk).
RUN apk add --no-cache git

COPY package.json package-lock.json ./
RUN npm ci

COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev && npm cache clean --force

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

LABEL org.opencontainers.image.source="https://github.com/redbricksoftware/eval-svc"
LABEL org.opencontainers.image.description="Standalone LLM evaluation service"
LABEL org.opencontainers.image.licenses="MIT"

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER node
EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3002) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "./dist/instrument.js", "dist/main.js"]
