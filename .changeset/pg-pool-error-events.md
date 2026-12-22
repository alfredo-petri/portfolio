---
"@portfolio/api": patch
"@portfolio/worker": patch
"@portfolio/db": patch
---

Register PostgreSQL pool errors as background events with a safe error code so terminated idle or checked-out connections no longer crash the API, the worker, the test harness or the database CLIs. Database CLI failures now print only a fixed category and an allowlisted safe code, without SQL, parameters, connection details or stacks. Pool shutdown is bounded for checked-out or stuck clients, and SIGTERM cleanly terminates API and worker processes even when a client never returns. Transaction checkout now releases the client when BEGIN fails, preventing the pool from leaking connections. Restart the API and worker to pick up the fix; no migration is required.
