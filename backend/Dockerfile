FROM node:24-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
  && update-ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @openai/codex @playwright/mcp playwright \
  && npx playwright install --with-deps chromium \
  && codex mcp add playwright -- npx @playwright/mcp@latest

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js ./

RUN mkdir -p /data/websites

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PUBLIC_HOST=127.0.0.1
ENV PORT=3000
ENV WEBSITE_BIND_HOST=0.0.0.0
ENV WEBSITE_PUBLIC_HOST=127.0.0.1
ENV WEBSITE_PORT_START=3100
ENV WEBSITE_WORKSPACE_DIR=/data/websites
ENV CODEX_MODEL=gpt-5.4-nano

EXPOSE 3000
EXPOSE 3100-3299

CMD ["node", "index.js"]
