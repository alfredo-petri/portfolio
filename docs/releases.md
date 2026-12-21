# Reader compatibility

## 0.3.0

The site moves to Astro. English is served at `/` and Brazilian Portuguese at `/pt-br`; update bookmarks and links that used `/en` or `/pt-BR`. Those addresses still redirect in a single step, temporarily (307) until the new addresses are confirmed stable. `/` no longer redirects Portuguese-speaking visitors: choose the language with the header link. The local development URL is now `http://localhost:4321`.

The documentation reader is unchanged (Morphic v0.1.0), but it is now pinned by commit. Run `pnpm docs:setup` once instead of cloning `../morphic`; see [MCP setup](mcp.md).

## 0.2.0

Local integration with the Morphic v0.1.0 reader. The `docs_version` result identifies the Portfolio checkout. The same release introduces pnpm for project scripts. Use a clean install from the pnpm lockfile when upgrading.

## 0.1.0

The initial prototype has no documentation MCP. No content or configuration migration is required.
