# Releases

## 0.4.1 — 2026-12-22

- @portfolio/shared-kernel@0.4.1
- @portfolio/access@0.4.1
- @portfolio/contact@0.4.1
- @portfolio/db@0.4.1
- @portfolio/telemetry@0.4.1
- Switch the documentation reader tooling to Morpheus v0.6.0, pinned by commit, and rename its manifest key, cache directory and environment variable to Morpheus, with no aliases. Run `pnpm docs:setup` again to populate `.cache/morpheus`; local scripts using the previous environment variable must adopt `MORPHEUS_DIR`.

## 0.4.0 — 2026-12-22

- Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.
- Updated dependencies [e46fd0a]
- @portfolio/shared-kernel@0.4.0
- @portfolio/access@0.4.0
- @portfolio/contact@0.4.0
- @portfolio/db@0.4.0
- @portfolio/telemetry@0.4.0

## 0.3.0 — 2026-12-21

- Rebuild the public site with Astro and React islands. English is now served at `/` and Brazilian Portuguese at `/pt-br`. The former `/en` and `/pt-BR` addresses, with or without a trailing slash, redirect to the new ones in a single hop. The site adds per-language metadata, a sitemap, a personal light and dark theme, keyboard navigation and a bilingual not-found page.

## 0.2.0 — Unreleased

- Added the user manual, read-only documentation MCP integration, reading skill and contract checks.
- Adopted pnpm for the prototype, including its lockfile and local Git hooks.
- Recorded the approved architecture and the transition from a public-only prototype to a bilingual publishing platform.

## 0.1.0 — Prototype

- Introduced the initial localized page, theme provider and styling tokens.
