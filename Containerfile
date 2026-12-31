# The DDSR Matter bridge as an image (ghcr.io/vwfox/matter-bridge), built by build-image.sh for
# amd64 and arm64; deploy/Dockerfile is the older way (built on the Pi 3). matter.js 0.18.0, the
# same line as the Matter runtime; @emfts/core comes from npm: 0.3.0-next.6 is what ../EMFTs/emfts
# holds. The models here are EPL (model/README.md); the Matter instances come from matter.js at run
# time. The data directory (Matter fabric, pairing code, config.json) is a volume. Runs as root:
# the portal's volume belongs to the container's root.
FROM docker.io/library/node:22-bookworm-slim
WORKDIR /app
# no debug logs of npm in the image
RUN export NPM_CONFIG_LOGS_MAX=0 && npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund --no-package-lock @emfts/core@0.3.0-next.6 @matter/main@0.18.0 @matter/nodejs@0.18.0 \
 && npm cache clean --force
COPY package.json ./
COPY model ./model
COPY profiles ./profiles
COPY src ./src
ENV NODE_ENV=production BRIDGE_DATA=/data
# Matter (UDP 5541), mDNS (UDP 5353), status page (TCP 18990): in the host's network
EXPOSE 5541/udp 18990/tcp
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/main.ts"]
