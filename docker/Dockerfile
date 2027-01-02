# syntax=docker/dockerfile:1
# Minimal release images for web, API, worker, the RUM gateway and operations (Spec 004,
# 4.1/T02/T03/T26). Shared deps/build stages compile the workspace once for every target.

ARG NODE_IMAGE=node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG POSTGRES_TOOLS_IMAGE=postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774

FROM ${NODE_IMAGE} AS base
ENV NODE_DISABLE_COMPILE_CACHE=1 \
    HUSKY=0
WORKDIR /src

# PostgreSQL 18 client tools extracted from the pinned Debian image for the operations job image.
FROM ${POSTGRES_TOOLS_IMAGE} AS postgres-tools
RUN mkdir -p /opt/pg-tools/bin /opt/pg-tools/lib \
    && cp /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore /opt/pg-tools/bin/ \
    && for binary in /opt/pg-tools/bin/pg_dump /opt/pg-tools/bin/pg_restore; do \
         ldd "$binary" | awk '{print $3}' | grep '^/' \
           | grep -Ev '/(lib|usr/lib)/x86_64-linux-gnu/(libc\.so|libm\.so|libresolv\.so|ld-linux)' \
           | sort -u | while read -r library; do cp -L "$library" /opt/pg-tools/lib/; done; \
       done \
    && packages="$(for binary in /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore; do ldd "$binary"; done \
         | awk '{print $3}' | grep '^/' \
         | grep -Ev '/(lib|usr/lib)/x86_64-linux-gnu/(libc\.so|libm\.so|libresolv\.so|ld-linux)' \
         | sort -u | while read -r library; do \
             (dpkg -S "$library" 2>/dev/null || dpkg -S "$(readlink -f "$library")" 2>/dev/null) | cut -d: -f1; \
           done; echo postgresql-client-18)" \
    && packages="$(printf '%s\n' $packages | sort -u | tr '\n' ' ')" \
    && awk -v names="$packages" 'BEGIN { n=split(names, a, " "); for (i=1;i<=n;i++) want[a[i]]=1 } BEGIN { RS=""; FS="\n" } { pkg=""; for (i=1;i<=NF;i++) if ($i ~ /^Package: /) pkg=substr($i,10); if (pkg in want) print $0 "\n" }' /var/lib/dpkg/status > /opt/pg-tools/dpkg-status \
    && test -s /opt/pg-tools/dpkg-status

FROM base AS deps
COPY docker/install-pnpm.mjs /tmp/install-pnpm.mjs
RUN node /tmp/install-pnpm.mjs
COPY . .
RUN pnpm install --frozen-lockfile

# Local development only (T04): source and dependencies baked at build time; Compose watches and
# syncs source edits into the container for Node --watch/Astro hot reload. No dev target is used
# by release images or the production Compose.
FROM deps AS dev
CMD ["node", "--version"]

# The release metadata is verified once; the release build and the one with test content start here.
FROM deps AS verified
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG MIGRATIONS_HASH
ARG CI_RUN_REF
ARG DESCRIPTOR_SHA256
COPY release-descriptor.json /src/release-descriptor.json
RUN test -n "$SERVICE_VERSION" \
    && test -n "$SERVICE_COMMIT_SHA" \
    && test -n "$PUBLIC_ORIGIN" \
    && test -n "$DEPLOYMENT_ENVIRONMENT" \
    && test -n "$CREATED_AT" \
    && test -n "$MIGRATIONS_HASH" \
    && test -n "$CI_RUN_REF" \
    && test -n "$DESCRIPTOR_SHA256"
RUN node scripts/release-descriptor.mts verify-build \
    --descriptor release-descriptor.json \
    --version "$SERVICE_VERSION" \
    --commit "$SERVICE_COMMIT_SHA" \
    --origin "$PUBLIC_ORIGIN" \
    --deployment-environment "$DEPLOYMENT_ENVIRONMENT" \
    --created-at "$CREATED_AT" \
    --migrations-hash "$MIGRATIONS_HASH" \
    --ci-run-ref "$CI_RUN_REF" \
    --descriptor-sha256 "$DESCRIPTOR_SHA256"

FROM verified AS build
# The content of the commit and its SEO texts, taken before the context was copied: the web build refuses
# any other.
ARG WEB_CONTENT_SHA256
RUN test -n "$WEB_CONTENT_SHA256"
ARG WEB_SEO_SHA256
RUN test -n "$WEB_SEO_SHA256"
# Vercel variables are deliberately absent; only descriptor metadata reaches the web build.
RUN WEB_ADAPTER=node \
    WEB_RUM=true \
    WEB_CONTENT_SHA256="$WEB_CONTENT_SHA256" \
    WEB_SEO_SHA256="$WEB_SEO_SHA256" \
    PUBLIC_ORIGIN="$PUBLIC_ORIGIN" \
    SERVICE_VERSION="$SERVICE_VERSION" \
    SERVICE_COMMIT_SHA="$SERVICE_COMMIT_SHA" \
    pnpm -r --if-present run build

# The image with test content is never released (Spec 005, CA-40 and CA-48). Its files are not in the
# context of the releases: only this build receives them, by the named contexts `web-test-content` and
# `web-test-seo`, that take the place of these empty stages. Without any of the two the build stops, and no
# registry is asked for the name.
FROM scratch AS web-test-content
FROM scratch AS web-test-seo

FROM verified AS build-web-test-content
# Never given. It is declared for the web build to see it and stop: Docker would only warn and go on.
ARG WEB_SEO_SHA256
RUN --mount=type=bind,from=web-test-content,target=/src/apps/web/content \
    --mount=type=bind,from=web-test-seo,target=/src/apps/web/seo \
    WEB_CONTENT=test \
    WEB_ADAPTER=node \
    WEB_RUM=true \
    PUBLIC_ORIGIN="$PUBLIC_ORIGIN" \
    SERVICE_VERSION="$SERVICE_VERSION" \
    SERVICE_COMMIT_SHA="$SERVICE_COMMIT_SHA" \
    pnpm --filter "@portfolio/web..." --if-present run build

FROM build AS export-web
RUN node scripts/release-runtime.mts --package @portfolio/web --target /runtime/app

FROM build-web-test-content AS export-web-test-content
RUN node scripts/release-runtime.mts --package @portfolio/web --target /runtime/app

FROM build AS export-api
RUN node scripts/release-runtime.mts --package @portfolio/api --target /runtime/app

FROM build AS export-worker
RUN node scripts/release-runtime.mts --package @portfolio/worker --target /runtime/app

FROM build AS export-rum-gateway
RUN node scripts/release-runtime.mts --package @portfolio/rum-gateway --target /runtime/app

FROM build AS export-operations
RUN node scripts/release-runtime.mts --package @portfolio/operations --target /runtime/operations

FROM base AS runtime-base
# The runtime never needs the package manager bundled with Node; removing it also drops its
# build-only dependencies from the image (T03 vulnerability scan).
RUN rm -rf /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack

FROM runtime-base AS runtime-web-base
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG DESCRIPTOR_SHA256
LABEL org.opencontainers.image.title="portfolio-web" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${SERVICE_COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/alfredo-petri/portfolio" \
      org.opencontainers.image.created="${CREATED_AT}" \
      io.portfolio.descriptor.sha256="${DESCRIPTOR_SHA256}" \
      io.portfolio.public-origin="${PUBLIC_ORIGIN}" \
      io.portfolio.deployment.environment="${DEPLOYMENT_ENVIRONMENT}"
RUN groupadd --system --gid 10001 portfolio \
    && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /app --shell /usr/sbin/nologin portfolio
WORKDIR /app
USER 10001:10001
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["dist/server/main.js"]

FROM runtime-web-base AS runtime-web
COPY --from=export-web /runtime/app /app

FROM runtime-web-base AS portfolio-web-test-content
LABEL org.opencontainers.image.title="portfolio-web-test-content" \
      io.portfolio.content="test"
COPY --from=export-web-test-content /runtime/app /app

FROM runtime-base AS runtime-api
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG DESCRIPTOR_SHA256
LABEL org.opencontainers.image.title="portfolio-api" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${SERVICE_COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/alfredo-petri/portfolio" \
      org.opencontainers.image.created="${CREATED_AT}" \
      io.portfolio.descriptor.sha256="${DESCRIPTOR_SHA256}" \
      io.portfolio.public-origin="${PUBLIC_ORIGIN}" \
      io.portfolio.deployment.environment="${DEPLOYMENT_ENVIRONMENT}"
RUN groupadd --system --gid 10002 portfolio \
    && useradd --system --uid 10002 --gid 10002 --no-create-home --home-dir /app --shell /usr/sbin/nologin portfolio
WORKDIR /app
COPY --from=export-api /runtime/app /app
USER 10002:10002
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["dist/server.js"]

FROM runtime-base AS runtime-worker
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG DESCRIPTOR_SHA256
LABEL org.opencontainers.image.title="portfolio-worker" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${SERVICE_COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/alfredo-petri/portfolio" \
      org.opencontainers.image.created="${CREATED_AT}" \
      io.portfolio.descriptor.sha256="${DESCRIPTOR_SHA256}" \
      io.portfolio.public-origin="${PUBLIC_ORIGIN}" \
      io.portfolio.deployment.environment="${DEPLOYMENT_ENVIRONMENT}"
RUN groupadd --system --gid 10003 portfolio \
    && useradd --system --uid 10003 --gid 10003 --no-create-home --home-dir /app --shell /usr/sbin/nologin portfolio
WORKDIR /app
COPY --from=export-worker /runtime/app /app
USER 10003:10003
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["dist/main.js"]

FROM runtime-base AS runtime-rum-gateway
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG DESCRIPTOR_SHA256
LABEL org.opencontainers.image.title="portfolio-rum-gateway" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${SERVICE_COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/alfredo-petri/portfolio" \
      org.opencontainers.image.created="${CREATED_AT}" \
      io.portfolio.descriptor.sha256="${DESCRIPTOR_SHA256}" \
      io.portfolio.public-origin="${PUBLIC_ORIGIN}" \
      io.portfolio.deployment.environment="${DEPLOYMENT_ENVIRONMENT}"
RUN groupadd --system --gid 10004 portfolio \
    && useradd --system --uid 10004 --gid 10004 --no-create-home --home-dir /app --shell /usr/sbin/nologin portfolio
WORKDIR /app
COPY --from=export-rum-gateway /runtime/app /app
USER 10004:10004
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["dist/main.js"]

# Derived one-shot job image for the host operations timers (Spec 004, 8.1/T44). It carries the
# packaged @portfolio/operations CLI plus PostgreSQL 18 pg_dump/pg_restore from the pinned image.
# It is tracked as the fifth release image (`operations`) in the manifest, OCI layout, SBOM and
# Trivy scan, and pinned by digest in the deployment environment (PORTFOLIO_OPERATIONS_IMAGE).
FROM runtime-base AS runtime-operations
ARG SERVICE_VERSION
ARG SERVICE_COMMIT_SHA
ARG PUBLIC_ORIGIN
ARG DEPLOYMENT_ENVIRONMENT
ARG CREATED_AT
ARG DESCRIPTOR_SHA256
LABEL org.opencontainers.image.title="portfolio-operations" \
      org.opencontainers.image.version="${SERVICE_VERSION}" \
      org.opencontainers.image.revision="${SERVICE_COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/alfredo-petri/portfolio" \
      org.opencontainers.image.created="${CREATED_AT}" \
      io.portfolio.descriptor.sha256="${DESCRIPTOR_SHA256}" \
      io.portfolio.public-origin="${PUBLIC_ORIGIN}" \
      io.portfolio.deployment.environment="${DEPLOYMENT_ENVIRONMENT}"
RUN groupadd --system --gid 10005 portfolio \
    && useradd --system --uid 10005 --gid 10005 --no-create-home --home-dir /app --shell /usr/sbin/nologin portfolio
WORKDIR /app
COPY --from=postgres-tools /opt/pg-tools /opt/pg-tools
# Preserve the dpkg package metadata for the copied PostgreSQL tools and shared libraries so
# Trivy and the image SBOM associate their vulnerabilities with the operations runtime.
RUN node -e 'const fs = require("node:fs"); const blocks = (text) => text.split(/\n\n/).map((entry) => entry.trim()).filter(Boolean); const name = (entry) => /^Package: (.+)$/m.exec(entry)?.[1]; const merged = new Map(); for (const entry of blocks(fs.readFileSync("/var/lib/dpkg/status", "utf8"))) merged.set(name(entry), entry); for (const entry of blocks(fs.readFileSync("/opt/pg-tools/dpkg-status", "utf8"))) merged.set(name(entry), entry); fs.writeFileSync("/var/lib/dpkg/status", `${[...merged.values()].join("\n\n")}\n`)'
ENV PATH="/opt/pg-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    LD_LIBRARY_PATH=/opt/pg-tools/lib
COPY --from=export-operations /runtime/operations /app
USER 10005:10005
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["dist/cli/prune-local-backups.js"]
