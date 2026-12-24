# Disposable nftables test image for the firewall ruleset contract (T44/compose job).
# Pinned Node base; nftables comes only from Debian bookworm's fixed package version.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
RUN apt-get update \
    && apt-get install -y --no-install-recommends nftables=1.0.6-2+deb12u2 \
    && rm -rf /var/lib/apt/lists/*
