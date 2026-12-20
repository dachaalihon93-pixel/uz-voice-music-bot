FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates ffmpeg python3 python3-pip \
  && pip3 install --no-cache-dir --break-system-packages --target /opt/py edge-tts \
  && rm -rf /var/lib/apt/lists/*

ENV PYTHONPATH=/opt/py

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js pdf-tools.js ./
COPY assets ./assets
COPY bin/yt-dlp ./bin/yt-dlp
RUN chmod +x ./bin/yt-dlp

CMD ["node", "index.js"]
