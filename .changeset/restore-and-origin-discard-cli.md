---
"@portfolio/operations": minor
"@portfolio/db": minor
---

Added the restoration and origin discard commands to the operations image. `fetch-backup` downloads and verifies one backup set, the config packages and every erasure batch with a read-only token, and replaces truncated copies when repeated; `restore-backup` writes the active configuration and runs `load`, `merge` and `verify` against a new database, tied to it by cluster and database identifiers; `isolated-origin` registers, watches, recovers and discards the old database. Commands that change something need the code printed by `--dry-run`. The code covers the whole plan (batches, configuration, authorization, uncovered interval, target and the text shown), so any change after the simulation is refused. Every refusal exits with a non-zero code and says what to do, and secrets only enter through private files. The operator guide has the complete, rehearsed procedure.

A final export that went back can now be replaced without the library: `restore-backup recompose` unites it with every valid batch, and `erasure-recompose` signs and publishes the result in the job that holds the signing key. Batches are united one at a time, so a year of hourly exports fits in the documented memory, and the clear dump is only accepted in a memory-backed directory (`PORTFOLIO_TEMP_DIRECTORY`).

`bootstrap-owner` accepts the owner data in a private file (`PORTFOLIO_OWNER_FILE`), which keeps it out of the arguments. The previous options still work.

Isolated origins are only discarded with proof. The state now records the birth time and a content fingerprint of the origin (a directory recreated with the same inode is refused), reaches the disk before the origin is renamed, and an absent origin without a recorded identity, or whose volume is not mounted, is never reported as discarded. A volume mounted by another process, a running or killed PostgreSQL, a link of the active database that leads nowhere and a tree that the job cannot remove completely are refused before anything is deleted.

An erasure batch with only its ciphertext is now reported, and refuses the restoration when it is newer than the last valid batch. Weekly and monthly copies are no longer published without the creation dates of their objects: a transient HEAD failure is retried, then alerted and completed by the next attempt. The config payload is limited to 48 KiB, which the 256 MB job can always inspect, base64 PEM and YAML block scalars of RSA and EC keys are accepted, and large random values are no longer mistaken for a private key.

Migration: an origin registered by an earlier version needs `isolated-origin recover` before its discard. `isolated-origin register` requires `PORTFOLIO_ORIGIN_SWITCHED_AT`, because the retention period runs from the switch. A config payload larger than 48 KiB must be reduced before it is published: a package cannot be split.
