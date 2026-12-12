# AI Notes — multi-arch image (build with --platform linux/arm64 for Raspberry Pi / umbrelOS)
#
# Node is pinned to an exact patch release so security fixes are explicit:
# 22.24.0 includes the October 2026 Node.js security release (>= 22.23.4) and
# a root store without eMudhra's compromised emSign roots. Bump deliberately.
FROM node:22.24.0-bookworm-slim

# Runtime libs needed by the QVAC native addons (worker runs on Bare):
#   libgomp1        — llama.cpp prebuilds (OpenMP)
#   libatomic1      — rocksdb-native
#   libssl3         — Bare runtime TLS (model downloads)
#   libvulkan1      — llama.cpp Vulkan GPU backend (loadable even if unused)
#   ca-certificates — system CA bundle; installed/upgraded on every build so
#                     distro revocations (e.g. Debian 20250419~deb12u2, which
#                     drops the emSign roots) land in the image. Build releases
#                     with --pull --no-cache so this layer is never reused.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates libgomp1 libatomic1 libssl3 libvulkan1 \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(grep -c MIICTjCCAdOgAwIBAgIKPPYHqWhwDtqLhDAKBggqhkjOPQQDAzBr /etc/ssl/certs/ca-certificates.crt)" = 0

WORKDIR /app

# Docker auto-populates TARGETARCH (arm64 / amd64) per build platform. QVAC's
# native prebuild dirs use Node's arch naming, where amd64 is spelled "x64".
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      arm64) echo "linux-arm64" > /tmp/keep-arch ;; \
      amd64) echo "linux-x64"   > /tmp/keep-arch ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac

COPY package.json package-lock.json .npmrc ./
COPY docker/nmtcpp-binding-stub.js /tmp/nmtcpp-binding-stub.js
RUN KEEP="$(cat /tmp/keep-arch)" \
  && npm ci --omit=dev \
  # @qvac/translation-nmtcpp's arm64 prebuild is compiled with ARM SVE
  # instructions and SIGILLs on CPUs without SVE (Raspberry Pi, Apple Silicon),
  # killing the QVAC worker at startup. This app never uses translation, so
  # swap the native binding for a JS stub on every arch (see the stub file).
  && cp /tmp/nmtcpp-binding-stub.js node_modules/@qvac/translation-nmtcpp/binding.js \
  && rm -rf node_modules/@qvac/translation-nmtcpp/prebuilds \
  # Strip native prebuilds for every platform except the one this image
  # targets — they account for ~3 GB of dead weight — plus the Android/iOS
  # payloads of react-native-bare-kit (server never loads them).
  && find node_modules -type d -name prebuilds -prune | while read -r p; do \
       for d in "$p"/*/; do \
         case "$d" in */"$KEEP"/) ;; *) rm -rf "$d" ;; esac; \
       done; \
     done \
  && rm -rf node_modules/react-native-bare-kit/android node_modules/react-native-bare-kit/ios

COPY index.js server.js ./
COPY lib ./lib
COPY public ./public

# Notes/uploads + downloaded model weights live here — mount both as volumes
# so they survive container upgrades (server.js writes qvac.config.json
# pointing the QVAC cache at /app/models on startup).
VOLUME ["/app/data", "/app/models"]

ENV PORT=5173
EXPOSE 5173

CMD ["node", "server.js"]
