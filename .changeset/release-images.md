---
"@portfolio/web": minor
"@portfolio/api": patch
"@portfolio/worker": patch
"@portfolio/rum-gateway": patch
---

Add the minimal release images for web (UID 10001), API (10002), worker (10003) and the RUM gateway (10004) in one multi-target Dockerfile on a digest-pinned Node 26 base, with pnpm 11.8.0 installed from its verified tarball, frozen-lockfile installation, a compiled JavaScript runtime without TypeScript sources, dev dependencies or test seams, and read-only rootfs/non-root/capability-drop tests. API and worker images carry `@portfolio/db` migrations and the packaged CLIs; the web wrapper compiles to JavaScript only when `WEB_ADAPTER=node` and starts from `dist/server/main.js`.

Add the immutable release descriptor and strict digest manifest contracts (`scripts/release-descriptor.mts`, `scripts/release-manifest.mts`, `scripts/release-oci.mts`): mutable tags and missing `sha256` digests are refused, the intermediate manifest binds the descriptor hash and SBOM/provenance attestations, the sealed final manifest binds the intermediate hash and same-digest evidence (`ci`, `heavy-drill`, `t44`, `validation`), and the OCI layout preserves the four buildx digests and labels. The new CI `images` job builds with SBOM/provenance, publishes and pulls only through a disposable authenticated loopback registry without any GHCR login or push on PR, checks the same web digest HTML in the four runtime modes with runtime indexing, checks aligned OpenTelemetry packages, and runs API/worker/gateway containers to prove in-flight work drains once under repeated signals. The `main` build preserves the OCI layout, descriptor and intermediate manifest as an artifact; heavy drill, final seal and real publication remain later steps.

Web build-only packages (including `shadcn`, React, Tailwind, Radix, fonts and `@astrojs/sitemap`) move to `devDependencies` so the deployed web runtime has no `@types/*`, Vitest, MSW or OTel exporters; workspace overrides pin patched `domutils`, `fast-uri` and `ip-address` for the pinned Trivy `HIGH`/`CRITICAL` fixable scan. Migration: install the updated frozen lockfile; tests need Docker with an explicit `PORTFOLIO_DOCKER_CONTEXT` for `pnpm test:images`.
