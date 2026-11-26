#!/bin/sh
# Copies the build context to the Pi and builds the image there (armv7).
# It does not start the container: deploy/run.sh does that.
# Usage: deploy/deploy.sh [pi@192.168.60.106]
set -e
TARGET=${1:-pi@192.168.60.106}
cd "$(dirname "$0")/.."
rsync -a --delete --exclude node_modules --exclude test --exclude data --exclude tmp --exclude .git ./ "$TARGET:/opt/ddsr-matter-bridge/"
ssh "$TARGET" 'mkdir -p /opt/ddsr-matter-bridge/node_modules/@emfts/core /opt/ddsr-matter-bridge-data'
rsync -a --delete ../EMFTs/emfts/package.json ../EMFTs/emfts/dist "$TARGET:/opt/ddsr-matter-bridge/node_modules/@emfts/core/"
ssh "$TARGET" 'cd /opt/ddsr-matter-bridge && docker build -f deploy/Dockerfile -t ddsr-matter-bridge .'
echo "image built. Start it with: deploy/run.sh $TARGET"
