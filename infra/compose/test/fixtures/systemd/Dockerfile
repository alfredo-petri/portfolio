# Disposable images with a real systemd as PID 1, to run the versioned units with stand-ins for Docker
# and nftables or, in the second stage, with a Docker engine of its own. The packages come from a Debian snapshot of the date of the pinned base, whose
# libsystemd0 they must match, verified with its archive keyring.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS stand-ins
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

FROM docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c AS engine

FROM stand-ins AS docker-host
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends iptables \
    && rm -rf /var/lib/apt/lists/*
# Static programs, in the place where the units look for the CLI.
COPY --from=engine /usr/local/bin/ /usr/bin/
COPY --from=engine /usr/local/libexec/docker/ /usr/libexec/docker/
VOLUME /var/lib/docker

# The two stages of a virtual machine, for what only another boot of a kernel proves. Kernel, QEMU and the
# rest come from the same dated snapshot, and stay inside these images: nothing is installed on the host.
FROM stand-ins AS guest
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends initramfs-tools linux-image-cloud-amd64 openssh-server \
    && rm -rf /var/lib/apt/lists/* \
    && systemctl unmask systemd-udevd.service \
    && systemctl enable ssh.service systemd-networkd.service

FROM stand-ins AS virtual-machine
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends e2fsprogs openssh-client qemu-system-x86 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=guest / /guest
