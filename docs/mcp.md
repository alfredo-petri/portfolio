# Local documentation MCP

## Setup

Use the public Morphic reader v0.1.0. From the parent of this checkout, prepare its sibling directory once. If you already have it, verify the version instead of cloning over your work.

```sh
git clone --branch v0.1.0 https://github.com/alfredo-petri/morphic.git
pnpm --dir morphic install --frozen-lockfile
pnpm --dir portfolio docs:check
```

Start `pnpm --silent docs:mcp` inside Portfolio or configure a local stdio client with your actual absolute paths:

```json
{
  "command": "node",
  "args": ["/work/morphic/tools/docs-mcp/server.ts", "/work/portfolio"]
}
```

## Tools

Ask “Which languages are available now and what is planned?” Call `docs_version` and `docs_index` with `{}`. Use `docs_search` with `{"query":"language"}`, `docs_read` with `{"id":"usage"}` or `docs_read_section` with `{"id":"usage","section":"Planned experience"}`.

The resource `portfolio://docs/usage` returns the original Markdown. Use the `portfolio-docs` skill over MCP Skills or load `.agents/skills/portfolio-docs/SKILL.md` with a compatible client. The server has no write operations or access to administrative data.

## Troubleshooting

If a document is missing, refresh the index and check spelling. If the client identifies the server as Morphic, set the second argument to the Portfolio checkout. Restart after updating the manual. A running stdio server waits for the client.
