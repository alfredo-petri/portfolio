# Local documentation MCP

## Setup

The reader is the public Morphic v0.1.0 tool, pinned by commit in `package.json` (`morphicReader`). From this checkout, run:

```sh
pnpm docs:setup
pnpm docs:check
```

`docs:setup` fetches that exact commit into `.cache/morphic` and installs it with its lockfile. It does not use or change other Morphic checkouts. To reuse your own checkout, set `MORPHIC_DIR`; the commands stop if its `HEAD` is not the pinned commit.

Start `pnpm --silent docs:mcp` inside Portfolio or configure a local stdio client with your actual absolute paths:

```json
{
  "command": "node",
  "args": ["/work/portfolio/.cache/morphic/tools/docs-mcp/server.ts", "/work/portfolio"]
}
```

## Tools

Ask “Which languages are available now and what is planned?” Call `docs_version` and `docs_index` with `{}`. Use `docs_search` with `{"query":"language"}`, `docs_read` with `{"id":"usage"}` or `docs_read_section` with `{"id":"usage","section":"Planned experience"}`.

The resource `portfolio://docs/usage` returns the original Markdown. Use the `portfolio-docs` skill over MCP Skills or load `.agents/skills/portfolio-docs/SKILL.md` with a compatible client. The server has no write operations or access to administrative data.

## Troubleshooting

If a document is missing, refresh the index and check spelling. If the client identifies the server as Morphic, set the second argument to the Portfolio checkout. Restart after updating the manual. A running stdio server waits for the client.
