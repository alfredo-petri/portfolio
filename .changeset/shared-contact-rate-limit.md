---
"@portfolio/api": minor
"@portfolio/db": minor
---

Share the contact submission limit (5 every 10 minutes per client) between API instances. With `CONTACT_RATE_LIMIT_SECRET`, submissions are counted in a new `UNLOGGED` PostgreSQL table under an HMAC of the client address, which is never stored; expired counts are ignored and deleted within 60 seconds. When the limit cannot be checked, or a request arrives through the Unix socket without a valid `X-Forwarded-For`, the API answers `503` and stores nothing. The backup drill now compares every `pgboss` table and requires the restored rate limit table to be unlogged and empty. Migration: run `pnpm db:migrate` before starting the new API, and set `CONTACT_RATE_LIMIT_SECRET` in `preview`, which now refuses to start without it or with repeated secrets, as `production` already did; `development` and `isolated` may omit it and count in memory.
