# x86-64 only: Bambu Studio publishes no ARM build for Linux.
FROM node:24-bookworm-slim

# ffmpeg reads the RTSPS camera of the P2S, tini reaps helper processes, python3 runs the slicing script,
# openscad builds models from code, xvfb gives Patchright's Chromium a display (it needs headful to pass the
# download page), and the libraries below it are what Bambu Studio's AppImage expects from the system.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg tini xvfb \
    python3 python3-numpy python3-pil openscad fonts-dejavu-core \
    libegl1 libgl1 libgstreamer-plugins-base1.0-0 libgtk-3-0 libosmesa6 libwebkit2gtk-4.1-0 \
  && rm -rf /var/lib/apt/lists/*

ARG BAMBU_STUDIO_URL=https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.62/BambuStudio_ubu22-v02.09.02.62-20261124164959.AppImage
ARG BAMBU_STUDIO_SHA256=1324e55aaac9805dc0b48667e3da9f789a149dcadd04ef8cef23fe9455838fe7
RUN cd /opt \
  && curl -fsSL -o studio.AppImage "$BAMBU_STUDIO_URL" \
  && echo "$BAMBU_STUDIO_SHA256  studio.AppImage" | sha256sum -c - \
  && chmod +x studio.AppImage \
  && ./studio.AppImage --appimage-extract > /dev/null \
  && mv squashfs-root bambu-studio \
  && chmod -R a+rX bambu-studio \
  && rm studio.AppImage

ENV NODE_ENV=production BAMBU_STUDIO_DIR=/opt/bambu-studio LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

# The postinstall script patches bambu-node and needs scripts/ and patches/.
COPY package.json package-lock.json ./
COPY scripts ./scripts
COPY patches ./patches
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Patchright (a stealth Playwright fork) downloads models whose site shows a human-check before the file,
# the way the user would by clicking "download" themselves. Installed here, not in package.json, so the
# stdio server stays slim; the gateway imports it lazily and only when MODEL_BROWSER is on. Its Chromium
# lives in a world-readable shared path so the unprivileged runtime user can launch it.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN npm install --no-save --no-audit --no-fund patchright@1.64.3 \
  && node_modules/.bin/patchright install --with-deps chromium \
  && chmod -R a+rX /opt/pw-browsers

COPY dist ./dist
COPY docker/gateway.mjs docker/catalog.mjs docker/browser-download.mjs ./docker/
COPY docker/slicer ./docker/slicer

# Named volumes take their owner from these folders.
RUN mkdir -p /models /uploads /sliced && chown node:node /uploads /sliced

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
# xvfb-run gives Chromium a display; with MODEL_BROWSER off, Xvfb just idles and costs nothing.
CMD ["xvfb-run", "-a", "node", "docker/gateway.mjs"]
