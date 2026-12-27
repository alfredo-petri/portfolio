---
"@portfolio/web": patch
---

Divide the test suite into named projects by nature (`functional`, `dom`, `process`, `tooling`, `infra`, `db`, `nginx`, `compose`, `deploy`, `images` and `e2e`), declared in `scripts/suite-projects.mts` and run in parallel parts by the CI, which ends in a single `ci` check. `pnpm test` takes projects or files, and `pnpm test:changed` runs only what a change may affect. The pre-push hook checks types and fast affected tests; the complete suite runs in the CI. The `ci` check refuses a skipped, missing or undeclared test, comparing what ran with the base.

The deploy CLI files are divided by declared test-name parts without moving them, the infra project has two parts, and the runbook project is reserved in three slices. Only the download of the pinned PostgreSQL image is retried; tests are never retried.

The inventory keeps the identity of declared skipped tests apart from executed ones, and a new skip or a removed skipped case fails the `ci` check. The reserved runbook slices set the full mutation mode as well as their index and total.
