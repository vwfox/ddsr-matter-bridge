#!/bin/sh
# Starts (or restarts) the bridge container on the Pi. Network host: Matter and mDNS
# need the real network (multicast, IPv6 link-local). The data directory on the Pi
# (/opt/ddsr-matter-bridge-data) keeps the fabric and the pairing code: do not delete it,
# else Apple Home must pair the bridge again.
# Usage: deploy/run.sh [pi@192.168.60.106]
set -e
TARGET=${1:-pi@192.168.60.106}
ssh "$TARGET" 'docker rm -f ddsr-matter-bridge 2>/dev/null || true
docker run -d --name ddsr-matter-bridge --restart unless-stopped --network host \
  -v /opt/ddsr-matter-bridge-data:/data \
  -e BRIDGE_BROKER=http://127.0.0.1:8887/ddsr/rest \
  -e BRIDGE_NET_IF=eth0.60 \
  -e BRIDGE_MATTER_PORT=5541 \
  -e BRIDGE_HTTP_PORT=18990 \
  ddsr-matter-bridge
docker logs --tail 20 ddsr-matter-bridge'
