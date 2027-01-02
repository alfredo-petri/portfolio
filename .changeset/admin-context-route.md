---
"@portfolio/access": minor
"@portfolio/api": minor
---

Add `GET /v1/admin/context`, which answers a signed-in operator with the administrative actions and languages of their active grants and the session expiry. It never grants access, does not renew the session, records `admin-context.read` for each authenticated decision and answers `503` when the session, the grants or the audit cannot be used within a 1-second database budget. There is no screen yet.
