---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/runtime-config": minor
"@portfolio/db": patch
---

Make the API and worker lifecycle predictable. Repeated `SIGTERM` or `SIGINT` signals no longer interrupt a drain in progress, and a worker stopped during startup exits with code 0. The API recovers the Unix socket left by a crashed process, refuses to start when the path belongs to a running process or is not a socket, and restricts the socket to mode `0660`. `WORKER_CONCURRENCY` (1 to 4, default 2) now limits simultaneous jobs across all queues together. Configuration restrictions to review before upgrading: `DEPLOYMENT_ENVIRONMENT` accepts only `production`, `staging`, `preview`, `isolated`, `development` or `test`; `NODE_ENV`, when set, accepts only `production`, `development` or `test`; `OTEL_EXPORTER_OTLP_ENDPOINT` accepts only HTTP(S) URLs without credentials, query or fragment, and its trailing slash is removed; `API_SOCKET_PATH` requires an explicit `PORTFOLIO_RUNTIME_ENV`; and in production the API refuses `TEST` and any `BETTER_AUTH_*` variable other than `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`.
