# Alfredo Petri — Portfolio

A bilingual engineering portfolio and technical publishing project. The goal is to make project decisions, trade-offs and outcomes accessible to engineers and hiring managers.

## What works today

- A Next.js 16 and React 19 prototype with a localized layout, metadata and system theme. The home page is still a placeholder.
- A versioned [user manual](docs/INDEX.md), read-only MCP documentation access, a reading skill and a CI contract for the manual.

## Local development

Use Node 26 LTS and pnpm 11.8.0. From this repository:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:3000/en` or `http://localhost:3000/pt-BR`. The current router still defaults to Brazilian Portuguese. The approved migration uses English at `/` and Portuguese at `/pt-br`.

| Command | Purpose |
| --- | --- |
| `pnpm lint` / `pnpm type-check` | Lint and static checking |
| `pnpm test` | Prototype Vitest command; no application test suite yet |
| `pnpm build` / `pnpm start` | Build and serve the current prototype |
| `pnpm docs:check` | Verify the manual via MCP after [reader setup](docs/mcp.md) |
| `pnpm --silent docs:mcp` | Serve the local manual over stdio |

## Approved direction

Astro pages and React islands, a Fastify API and a PostgreSQL-backed worker will run in Docker on a self-hosted VPS. [Morphic](https://github.com/alfredo-petri/morphic) owns visual patterns. [Scriptum](https://github.com/alfredo-petri/scriptum) owns editorial workflows and configurable AI agents. Their initial releases provide documentation tooling and contracts. The runtime integrations, admin UI and deployment pipeline are planned.

The engineering workflow combines DDD, approved specifications and test-first delivery. See the [maintainer index](aicontext/INDEX.md), [foundation specification](specs/001-foundation.md), [release notes](CHANGELOG.md) and [MIT license](LICENSE).
