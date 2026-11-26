# Image of the DDSR Matter bridge. Official Node image (Node 24 has no armv7 build, Pi 3).
# matter.js 0.18.0 (the same line as the Matter runtime). EMFTs is copied as built package
# (dist); its only dependency sax is installed here. Code and model are baked in; the data
# directory (Matter fabric, pairing code, config.json) is a volume.
FROM node:22-bookworm-slim
WORKDIR /opt/ddsr-matter-bridge
RUN npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund @matter/main@0.18.0 @matter/nodejs@0.18.0 sax@^1.4.3
COPY node_modules/@emfts ./node_modules/@emfts
COPY package.json ./
COPY model ./model
COPY profiles ./profiles
COPY src ./src
ENV BRIDGE_DATA=/data
VOLUME /data
# Matter (UDP 5541), mDNS (UDP 5353), status page (TCP 18990): run with --network host
EXPOSE 5541/udp 18990/tcp
ENTRYPOINT ["node", "--experimental-strip-types", "--no-warnings", "src/main.ts"]
