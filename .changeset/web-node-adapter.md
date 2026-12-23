---
"@portfolio/web": minor
---

Add the optional Node adapter build for the web app (`WEB_ADAPTER=node`), which emits `dist/client` and `dist/server` while leaving the default static build and Vercel behavior unchanged. The new process wrapper serves prerendered pages and assets over a Unix socket, emits runtime `X-Robots-Tag`, `robots.txt` and sitemap according to `PORTFOLIO_RUNTIME_ENV`, keeps HTML identical across the four runtime modes of the same digest, validates its configuration with `@portfolio/runtime-config`, and drains in-flight requests on `SIGTERM`/`SIGINT` within `SHUTDOWN_TIMEOUT_MS` (3000–4000 ms). Node builds read only `PUBLIC_ORIGIN`, `SERVICE_VERSION` and `SERVICE_COMMIT_SHA` for public metadata and never derive them from Vercel variables.
