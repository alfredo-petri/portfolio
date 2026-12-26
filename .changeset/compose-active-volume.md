---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/operations": minor
---

Choose the PostgreSQL volume of production with `PORTFOLIO_POSTGRES_VOLUME`, so the stack can come back on a restored database. Compose no longer creates that volume, and every start and reload refuses a name that is not valid, a missing or empty volume, a sealed origin and a volume that another container uses; the first installation now creates it explicitly. Every PostgreSQL container on the volume holds an exclusive lock before starting the server and refuses a second one with the holder of the lock, and after the start the unit stops and refuses any other container that mounts the volume. Keep the four R2 variables out of the manual backup job even when the old host file or the operator environment sets them. Add the `local-backup` and `pre-migration-backup` jobs with only the networks and secrets that each one needs, and the versioned directory of the restorations. Load the host firewall after the temporary files are set up, which could keep the stack down after a reboot. Limit the alert e-mails to 10 per code and UTC day, except the first about each problem and the news of a critical state, and keep following the other problems of an alert while one check has no answer.
