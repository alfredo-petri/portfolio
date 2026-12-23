---
"@portfolio/db": minor
"@portfolio/api": minor
"@portfolio/worker": minor
---

Run the API, worker, migrations, operator commands and backup with separate least-privilege PostgreSQL logins. The new `pnpm db:provision-roles` command reads `DATABASE_ADMIN_URL` and the `PORTFOLIO_*_PASSWORD` variables, creates `portfolio_migration`, `portfolio_api`, `portfolio_worker`, `portfolio_backup` and the `portfolio_erasure_trigger` owner, which cannot log in, and makes the migration role the owner of existing managed objects. It sends only SCRAM verifiers, so passwords never reach the server log, and accepts only printable ASCII passwords. Run it again to change passwords.

`db:migrate` now grants each role exactly what it uses. The worker cannot read the name, email or text of contact messages, the API cannot change them, and neither can write the erasure registry directly. The backup login can run `pg_dump` but cannot read the rate-limit keys. The worker no longer rebuilds queue indexes; the migration login does it when needed.

Migration: run `pnpm db:provision-roles` first. Then use the migration login for `db:migrate`, `bootstrap-owner`, `revoke-grant` and restores, the API and worker logins for each service, and the backup login for dumps and erasure exports. Restore into an empty, provisioned database with `pg_restore --no-owner --no-acl`, then run `db:migrate`.
