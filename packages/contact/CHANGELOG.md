# @portfolio/contact

## 0.5.0

### Minor Changes

- d666756: Register every erasure request in the new `app.erasure_registry` table, without personal data. Each request has one row per organization and operation, written in the same transaction as its effect: `pending`, then `done` or `denied`. The `sequence` of the rows follows the order of the commits, so a later export can tell what it already covers. The worker now recovers confirmed erasures that lost their job: when the shutdown deadline expired and the queue failed to take a waiting job back, the job was completed without running and the erasure stayed pending forever. Those erasures are queued again at startup and every minute, once across workers. An erasure that used up its three attempts is marked in the new `app.operation.exhausted_at` column, stays pending and is never retried by itself; send a new confirmed request to try again. The queue now stores only the name and code of an erasure error, without SQL or sender data. `db:check` refuses migrations that end without the registry trigger, and the backup drill requires the restored database to go on registering erasures. Migration: run `pnpm db:migrate`, which registers the existing erasures of a 0.4.2 database. It holds new submissions and erasure requests for a moment; if another transaction keeps the operations locked for 3 seconds, it exits with code 1 without any effect and can be repeated. Erasures of 0.4.2 that were already exhausted are marked by the worker when their failed job or dead letter still exists; without either, they get up to three new attempts.
- 28f7c8b: Added isolated local restoration for backups created by `@portfolio/operations`, with erasure-registry fusion and confirmed discard of the restored origin. Restoration validates the Ed25519 manifest, baseline, encrypted dump, historical and active configuration from the owner inventory, signed erasure batches (including `hold/`), coverage and explicit owner authorization before touching a new empty provisioned database; it runs `pg_restore` with the migration login, verifies per-table `app`/`auth`/`pgboss` counts, migration hash and the empty `UNLOGGED` rate-limit table, migrates to the expected hash, merges the registry by organization and operation (highest `stateVersion`, batch tie-break, maximum non-regressing sequence), applies `done`/`pending` erasure and discards jobs in `contact.erase` and `contact.erase.dead` by payload `operationId`, keeps `denied` without erasure, reports `failed` for the owner, deletes sessions/verifications/OAuth tokens, revokes grants and runs an explicit owner bootstrap. Missing or invalid batches, replaced keys, tampered artifacts, older sequence/coverage, excessive gaps and final-export failure fail closed; only a simulated total loss with explicit audited owner confirmation accepts an uncovered interval. Legacy 0.4.2 backups without `app.erasure_registry` restore with sequence 0 after migrations, and two consecutive restorations keep history and sequence. The worker now refuses a pending operation whose registry is already closed (`done`/`denied`) through the new SECURITY DEFINER `app.erasure_registry_state` function without direct table privileges, and the recovery loop does not requeue it. Restored origins are isolated with a configurable 7-day default retention, expiry alerts never remove them, and discard requires an origin-specific owner confirmation distinct from the restoration authorization with audited refusals, failures and verified removal.
- cc5684e: Compile the workspace packages and Node apps (`api`, `worker` and `rum-gateway`) to JavaScript ESM in `dist/` and package them outside the checkout. Package exports keep `types`, `development` and `production` on `src/*.ts` with `default` on `dist/*.js`; manifests declare `files` so deployment includes `dist` (and the database migrations and SQL) despite the ignored `dist/` directory. `pnpm deploy --prod --legacy --no-optional --ignore-scripts` from a disposable workspace, followed by removing TypeScript files from packaged `node_modules` and links outside the package, produces a self-contained runtime without `devDependencies`, `.ts` sources or external `node_modules`; the API, worker, gateway and database CLIs (`migrate`, `bootstrap-owner`, `revoke-grant`, `provision-roles`) run with plain `node dist/...` and fail closed without `SERVICE_VERSION` when the product manifest is absent. `start` for the Node apps runs `dist`; development and direct test processes keep reading TypeScript sources.
- ea5d747: Keep a single active owner per organization: `bootstrap-owner` now refuses another email while an owner grant is active, and the new `revoke-grant --grant-id <uuid> --confirm` command revokes a grant and audits it without personal data. Both commands limit the database connection to 2 seconds by default (`--connect-timeout-ms`), and `migrate`, `bootstrap-owner` and `revoke-grant` report a connection timeout as `could not connect to the database`. Owner changes are serialized per organization without deadlocking with requests or jobs in progress. Audit entries and the `contact.message-erased` event now carry the request or job trace, and authorized operation reads are audited. Databases that already have more than one active owner must revoke the extra grants before running `bootstrap-owner` again.

### Patch Changes

- 5200d5c: Keep the release descriptor tests independent from the current product version. They now derive the expected version from the root `package.json`, so `verify-build`, divergent-version refusals, suffix cases and the elevated web metadata check keep passing after `release:version` bumps the product manifest. The documentation reader guard now ignores tracked files removed from the working tree when `release:version` consumes changesets.
- f16dfc3: Add Vitest V8 coverage (`@vitest/coverage-v8` pinned to the resolved Vitest version) with the root `pnpm test:coverage` command and per-package HTML and JSON summary reports, without a minimum threshold.
- Updated dependencies [5200d5c]
- Updated dependencies [cc5684e]
- Updated dependencies [f16dfc3]
  - @portfolio/access@0.5.0
  - @portfolio/shared-kernel@0.5.0

## 0.4.2

### Patch Changes

- @portfolio/access@0.4.2
  - @portfolio/shared-kernel@0.4.2

## 0.4.1

### Patch Changes

- @portfolio/access@0.4.1
  - @portfolio/shared-kernel@0.4.1

## 0.4.0

### Minor Changes

- e46fd0a: Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.

### Patch Changes

- Updated dependencies [e46fd0a]
  - @portfolio/access@0.4.0
  - @portfolio/shared-kernel@0.4.0
