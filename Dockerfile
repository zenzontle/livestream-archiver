# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm install --frozen-lockfile --ignore-scripts --prod

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
# yt-dlp lives in a venv owned by the app user so it can update itself at runtime.
RUN python3 -m venv /opt/yt-dlp \
  && /opt/yt-dlp/bin/pip install --no-cache-dir --disable-pip-version-check "yt-dlp[default]" \
  && chown -R node:node /opt/yt-dlp \
  && mkdir -p /config /data && chown node:node /config /data
ENV PATH="/opt/yt-dlp/bin:$PATH" \
  NODE_ENV=production \
  CONFIG_PATH=/config/config.yaml \
  AUTH_LISTEN_HOST=0.0.0.0 \
  YTDLP_AUTO_UPDATE=true \
  YTDLP_UPDATE_COMMAND='/opt/yt-dlp/bin/pip install --quiet --no-cache-dir --disable-pip-version-check -U "yt-dlp[default]"'
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh ./
USER node
VOLUME ["/config", "/data"]
EXPOSE 8085
ENTRYPOINT ["tini", "--", "sh", "/app/docker-entrypoint.sh"]
CMD ["run"]
