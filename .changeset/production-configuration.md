---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/runtime-config": minor
---

Add `@portfolio/runtime-config` and refuse unsafe API and worker configuration before startup. `PORTFOLIO_RUNTIME_ENV=production` now turns on the production gates: a dedicated Unix socket instead of `HOST`/`PORT`, the canonical HTTPS origin, distinct secrets, GitHub credentials, a release version and commit, an OTLP endpoint and database credentials. The API trusts `X-Forwarded-*` only from its immediate local proxy. Migration: `WEB_ORIGINS` and `BETTER_AUTH_URL` must be exact origins (no trailing slash or path), HTTP is accepted only for loopback origins in development, `WORKER_HEALTH_HOST` accepts only `127.0.0.1` or `::1`, unknown `PORTFOLIO_*` variables are refused, and `PORTFOLIO_RUNTIME_ENV` is required when `NODE_ENV` or `DEPLOYMENT_ENVIRONMENT` is `production`.
