# Disposable image with a real systemd as PID 1, to run the versioned units with stand-ins for Docker
# and nftables. The packages come from a Debian snapshot of the date of the pinned base, whose
# libsystemd0 they must match, verified with its archive keyring.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
    && printf '%s\n' \
       'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] http://snapshot.debian.org/archive/debian/20261219T000000Z bookworm main' \
       'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] http://snapshot.debian.org/archive/debian-security/20261219T000000Z bookworm-security main' \
       > /etc/apt/sources.list \
    && apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends dbus python3 systemd \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/systemd/system/*.wants/* /lib/systemd/system/multi-user.target.wants/* \
    && systemctl mask systemd-udevd.service systemd-sysctl.service systemd-logind.service \
       getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
