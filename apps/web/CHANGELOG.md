# @portfolio/web

## 0.4.2

No changes in this release.

## 0.4.1

### Patch Changes

- 06469f2: Switch the documentation reader tooling to Morpheus v0.6.0, pinned by commit, and rename its manifest key, cache directory and environment variable to Morpheus, with no aliases. Run `pnpm docs:setup` again to populate `.cache/morpheus`; local scripts using the previous environment variable must adopt `MORPHEUS_DIR`.

## 0.4.0

### Minor Changes

- e46fd0a: Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.

## 0.3.0

### Minor Changes

- e42a142: Rebuild the public site with Astro and React islands. English is now served at `/` and Brazilian Portuguese at `/pt-br`. The former `/en` and `/pt-BR` addresses, with or without a trailing slash, redirect to the new ones in a single hop. The site adds per-language metadata, a sitemap, a personal light and dark theme, keyboard navigation and a bilingual not-found page.
