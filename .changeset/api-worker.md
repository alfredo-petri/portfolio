---
"@portfolio/access": minor
"@portfolio/api": minor
"@portfolio/contact": minor
"@portfolio/db": minor
"@portfolio/shared-kernel": minor
"@portfolio/telemetry": minor
"@portfolio/web": minor
"@portfolio/worker": minor
---

Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.
