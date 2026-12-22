---
"@portfolio/api": patch
"@portfolio/worker": patch
"@portfolio/db": patch
---

Register PostgreSQL pool errors as background events with a safe error code so terminated idle or checked-out connections no longer crash the API, the worker, the test harness or the database CLIs. Database CLI failures print only a fixed category and an allowlisted safe code, without SQL, parameters, connection details or stacks; invalid arguments also use a fixed message. When the bootstrap pool does not close in time, the CLI reports whether the operation completed and exits with code 1 after flushing the message. Migration connection and shutdown are bounded without limiting migration duration. Pool shutdown is bounded for checked-out or stuck clients, and SIGTERM terminates API and worker processes even when a client never returns. Transaction checkout releases the client when BEGIN fails, preventing pool leaks. Restart the API and worker to pick up the fix; no migration is required.
