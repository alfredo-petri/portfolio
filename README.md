# Alfredo Petri — Portfolio

A bilingual engineering portfolio and technical publishing project. The goal is to make project decisions, trade-offs and outcomes accessible to engineers and hiring managers.

## What works today

- An Astro site with React islands in `apps/web`: English at `/` and Brazilian Portuguese at `/pt-br`, per-language metadata and sitemap, a personal light and dark theme and a bilingual not-found page. The former `/en` and `/pt-BR` addresses redirect to the new ones.
- A Fastify API in `apps/api` with Better Auth, contact message submission, administration and erasure routes, operation status and health checks, plus a pg-boss worker in `apps/worker` for notification, erasure and retention. They use PostgreSQL 18 with Drizzle migrations, contextual access policies, idempotent operations and OpenTelemetry/Pino telemetry.
- A versioned [user manual](docs/INDEX.md), read-only MCP documentation access, a reading skill and a CI contract for the manual.

## Local development

Use Node 26 LTS and pnpm 11.8.0. From this repository:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:4321/` or `http://localhost:4321/pt-br`.

| Command | Purpose |
| --- | --- |
| `pnpm lint` / `pnpm type-check` / `pnpm format:check` | Lint, static checking and formatting |
| `pnpm test:changed` / `pnpm test <file>` | Tests that the difference from `main` may affect, or only the given files; the complete suite runs in the CI |
| `pnpm test` / `pnpm test:<project>` | Every project that needs no Docker, or one project (`pnpm test:list` shows them) |
| `pnpm build` | Compile the workspace packages and Node apps to JavaScript in `dist/` and build the site |
| `pnpm test:e2e` | Run the Playwright release suite against the images built by `pnpm test:images` behind the test Nginx (Docker via `PORTFOLIO_DOCKER_CONTEXT`, `PORTFOLIO_RELEASE_IMAGE_STATE` from that build, and installed Playwright browsers) |
| `pnpm dev:api` / `pnpm dev:worker` | Run the API or worker with reload after `pnpm db:migrate` |
| `pnpm db:provision-roles` | Provision the least-privilege PostgreSQL roles and managed object ownership (secret passwords stay in environment variables) |
| `pnpm db:migrate` | Apply Drizzle migrations, reconcile pg-boss queues and schedules, and grant the reviewed role privileges |
| `pnpm test:db` | Integration suites against real PostgreSQL 18 and Docker (CA22) |
| `pnpm test:images` | Release image build with SBOM/provenance, loopback OCI registry, Trivy scan and image runtime tests (T01/T02/T03/T26/T27/T33/T39; `PORTFOLIO_DOCKER_CONTEXT` explicit) |
| `pnpm test:compose` | Disposable Docker networks, jobs and operations against PostgreSQL 18 and MinIO (T02/T07/T13/T14; `PORTFOLIO_DOCKER_CONTEXT` explicit) |
| `pnpm operations:backup-external` / `operations:erasure-export` / `operations:upload-config` / `operations:verify-backups` | One-shot R2 jobs for the external backup/GFS, cumulative erasure export, immutable config package and public-key verification |
| `pnpm changeset` | Describe a change for the next release |
| `pnpm docs:check` | Verify the manual via MCP after [reader setup](docs/mcp.md) |
| `pnpm --silent docs:mcp` | Serve the local manual over stdio |

## Approved direction

Astro pages and React islands, a Fastify API and a PostgreSQL-backed worker will run in Docker on a self-hosted VPS. [Morpheus](https://github.com/alfredo-petri/morpheus) owns visual patterns. [Scriptum](https://github.com/alfredo-petri/scriptum) owns editorial workflows and configurable AI agents. Their initial releases provide documentation tooling and contracts. The runtime integrations, admin UI and deployment pipeline are planned.

The engineering workflow combines DDD, approved specifications and test-first delivery. See the [maintainer index](aicontext/INDEX.md), [foundation specification](specs/001-foundation.md), [release notes](CHANGELOG.md) and [MIT license](LICENSE).
