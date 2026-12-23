---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/contact": minor
"@portfolio/db": minor
---

Keep a single active owner per organization: `bootstrap-owner` now refuses another email while an owner grant is active, and the new `revoke-grant --grant-id <uuid> --confirm` command revokes a grant and audits it without personal data. Both commands limit the database connection to 2 seconds by default (`--connect-timeout-ms`). Audit entries and the `contact.message-erased` event now carry the request or job trace, and authorized operation reads are audited. Databases that already have more than one active owner must revoke the extra grants before running `bootstrap-owner` again.
