# OpenTunes web version — serves the renderer UI and REST API over HTTP.
# All dependencies are pure JS, so no build toolchain is needed.
FROM node:24-alpine

# tini: small init so Ctrl-C / docker stop is forwarded to Node cleanly.
# ffmpeg: decodes tracks to pre-generate their waveforms after each scan.
RUN apk add --no-cache tini ffmpeg

WORKDIR /app

# Install production deps first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App source (see .dockerignore for what is excluded).
COPY . .

# Library metadata (JSON, waveform + cover cache) lives here. Mount a volume
# to persist it across container restarts.
ENV OPENTUNES_DATA_DIR=/data
ENV PORT=8321
ENV HOST=0.0.0.0
VOLUME ["/data"]

# Mount your music read-only, e.g. -v ~/Music:/music:ro, then add "/music"
# as a folder from the UI.
EXPOSE 8321

ENTRYPOINT ["tini", "--"]
CMD ["node", "web/server.js"]
