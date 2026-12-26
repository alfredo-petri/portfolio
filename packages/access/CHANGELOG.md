# @portfolio/access

## 0.5.0

### Minor Changes

- cc5684e: Compile the workspace packages and Node apps (`api`, `worker` and `rum-gateway`) to JavaScript ESM in `dist/` and package them outside the checkout. Package exports keep `types`, `development` and `production` on `src/*.ts` with `default` on `dist/*.js`; manifests declare `files` so deployment includes `dist` (and the database migrations and SQL) despite the ignored `dist/` directory. `pnpm deploy --prod --legacy --no-optional --ignore-scripts` from a disposable workspace, followed by removing TypeScript files from packaged `node_modules` and links outside the package, produces a self-contained runtime without `devDependencies`, `.ts` sources or external `node_modules`; the API, worker, gateway and database CLIs (`migrate`, `bootstrap-owner`, `revoke-grant`, `provision-roles`) run with plain `node dist/...` and fail closed without `SERVICE_VERSION` when the product manifest is absent. `start` for the Node apps runs `dist`; development and direct test processes keep reading TypeScript sources.

### Patch Changes

- 5200d5c: Keep the release descriptor tests independent from the current product version. They now derive the expected version from the root `package.json`, so `verify-build`, divergent-version refusals, suffix cases and the elevated web metadata check keep passing after `release:version` bumps the product manifest. The documentation reader guard now ignores tracked files removed from the working tree when `release:version` consumes changesets.
- f16dfc3: Add Vitest V8 coverage (`@vitest/coverage-v8` pinned to the resolved Vitest version) with the root `pnpm test:coverage` command and per-package HTML and JSON summary reports, without a minimum threshold.
- Updated dependencies [5200d5c]
- Updated dependencies [cc5684e]
- Updated dependencies [f16dfc3]
  - @portfolio/shared-kernel@0.5.0

## 0.4.2

### Patch Changes

- @portfolio/shared-kernel@0.4.2

## 0.4.1

### Patch Changes

- @portfolio/shared-kernel@0.4.1

## 0.4.0

### Minor Changes

- e46fd0a: Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services.

### Patch Changes

- Updated dependencies [e46fd0a]
  - @portfolio/shared-kernel@0.4.0
