---
"@portfolio/api": minor
---

Prepare an internal MCP tool for checking the status of an erasure request made by the caller, without reading any messages. The tool rechecks authorization and returns the status only after the required audit records are confirmed. It gives the same response for missing requests and requests made by someone else. This change uses test adapters and exposes no endpoint.
