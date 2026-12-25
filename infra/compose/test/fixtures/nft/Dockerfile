# Disposable nftables test image for the firewall ruleset contract (T44/compose job).
# Pinned Node base; nftables 1.0.6-2+deb12u2 and iproute2 come from a dated Debian bookworm
# snapshot so a mirror update cannot remove the pinned package version. HTTPS is unavailable in
# the slim base without ca-certificates, so the snapshot is consumed over HTTP with apt package
# signatures verified with the base Debian archive keyring via signed-by.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
    && printf '%s\n' \
       'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] http://snapshot.debian.org/archive/debian/20250101T000000Z bookworm main' \
       'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] http://snapshot.debian.org/archive/debian-security/20250101T000000Z bookworm-security main' \
       > /etc/apt/sources.list \
    && apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends nftables=1.0.6-2+deb12u2 iproute2 \
    && rm -rf /var/lib/apt/lists/*
