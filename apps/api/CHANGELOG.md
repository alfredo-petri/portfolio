# @portfolio/api

## 0.4.2

### Patch Changes

- 5134106: Register PostgreSQL pool errors as background events with a safe error code so terminated idle or checked-out connections no longer crash the API, the worker, the test harness or the database CLIs. Database CLI failures print only a fixed category and an allowlisted safe code, without SQL, parameters, connection details or stacks; invalid arguments also use a fixed message. When the bootstrap pool does not close in time, the CLI reports whether the operation completed and exits with code 1 after flushing the message. Migration connection and shutdown are bounded without limiting migration duration. Pool shutdown is bounded for checked-out or stuck clients, and SIGTERM terminates API and worker processes even when a client never returns. Transaction checkout releases the client when BEGIN fails, preventing pool leaks. Restart the API and worker to pick up the fix; no migration is required.
- Updated dependencies [5134106]
  - @portfolio/db@0.4.2
  - @portfolio/access@0.4.2
  - @portfolio/contact@0.4.2
  - @portfolio/shared-kernel@0.4.2
  - @portfolio/telemetry@0.4.2

## 0.4.1

### Patch Changes

- @portfolio/access@0.4.1
  - @portfolio/contact@0.4.1
  - @portfolio/db@0.4.1
  - @portfolio/shared-kernel@0.4.1
  - @portfolio/telemetry@0.4.1

## 0.4.0

### Minor Changes

- e46fd0a: Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.

### Patch Changes

- Updated dependencies [e46fd0a]
  - @portfolio/access@0.4.0
  - @portfolio/contact@0.4.0
  - @portfolio/db@0.4.0
  - @portfolio/shared-kernel@0.4.0
  - @portfolio/telemetry@0.4.0
