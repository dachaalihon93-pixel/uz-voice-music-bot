FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js pdf-tools.js ./
COPY assets ./assets
COPY bin/yt-dlp ./bin/yt-dlp
RUN chmod +x ./bin/yt-dlp

CMD ["node", "index.js"]
