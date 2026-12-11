# Inkform: one container = web app + API + headless Blender workers.
FROM node:22-bookworm-slim

ARG BLENDER_VERSION=4.5.15
ARG BLENDER_SERIES=4.5

# Blender's runtime libraries (no GPU needed: the worker only builds and exports meshes)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils libx11-6 libxi6 libxxf86vm1 libxfixes3 libxrender1 \
      libxkbcommon0 libsm6 libxext6 libgl1 libegl1 libglu1-mesa libgomp1 \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://download.blender.org/release/Blender${BLENDER_SERIES}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
      | tar -xJ -C /opt \
  && ln -s /opt/blender-${BLENDER_VERSION}-linux-x64/blender /usr/local/bin/blender \
  && blender --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production \
    PORT=8080 \
    BLENDER_PATH=/usr/local/bin/blender \
    BLENDER_WORKERS=2 \
    DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "--import", "tsx", "server/index.ts"]
