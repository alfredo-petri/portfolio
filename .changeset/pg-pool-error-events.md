---
"@portfolio/api": patch
"@portfolio/worker": patch
"@portfolio/db": patch
---

Register PostgreSQL pool errors as background events so terminated idle or checked-out connections no longer crash the API, the worker, the test harness or `bootstrap-owner`. The bootstrap CLI now prints a clear failure and exits with code 1, and pools are drained before test database teardown. Restart the API and worker to pick up the fix; no migration is required.
