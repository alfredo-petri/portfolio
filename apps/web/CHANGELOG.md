# @portfolio/web

## 0.4.0

### Minor Changes

- e46fd0a: Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.

## 0.3.0

### Minor Changes

- e42a142: Rebuild the public site with Astro and React islands. English is now served at `/` and Brazilian Portuguese at `/pt-br`. The former `/en` and `/pt-BR` addresses, with or without a trailing slash, redirect to the new ones in a single hop. The site adds per-language metadata, a sitemap, a personal light and dark theme, keyboard navigation and a bilingual not-found page.
