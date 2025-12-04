# -----------------------------------------------------
# ForConnect AI Voice – Optimized Dockerfile (Fly.io)
# Minimalni image sa podrškom za µ-law / PCM / WAV
# -----------------------------------------------------

FROM node:18-slim

# Install only the necessary audio dependencies (tiny!)
# - sox           → minimalni audio tool
# - libsox-fmt-all → podrška za wav, ulaw, alaw, pcm
# - libavcodec-extra → ponekad neophodan za PCM pipelines
# Sve ovo je daleko manje od ffmpeg paketa.
RUN apt-get update && apt-get install -y \
    sox \
    libsox-fmt-all \
    libavcodec-extra \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY . .

EXPOSE 8080

CMD ["node", "server.js"]
