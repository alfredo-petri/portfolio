---
"@portfolio/operations": minor
---

Added the restoration and origin discard commands to the operations image. `fetch-backup` downloads and verifies one backup set, the config packages and every erasure batch with a read-only token; `restore-backup` writes the active configuration and runs `load`, `merge` and `verify` against a new database, tied to it by cluster and database identifiers; `isolated-origin` registers, watches, recovers and discards the old database. Destructive steps need the code printed by `--dry-run`, every refusal exits with a non-zero code and says what to do, and secrets only enter through private files. The operator guide has the complete, rehearsed procedure.

Isolated origins are only discarded with proof. The state now records the birth time and a content fingerprint of the origin (a directory recreated with the same inode is refused), reaches the disk before the origin is renamed, and an absent origin without a recorded identity, or whose volume is not mounted, is never reported as discarded. A volume mounted by another process, a running or killed PostgreSQL, a link of the active database that leads nowhere and a tree that the job cannot remove completely are refused before anything is deleted.

An erasure batch with only its ciphertext is now reported, and refuses the restoration when it is newer than the last valid batch. Weekly and monthly copies are no longer published without the creation dates of their objects: a transient HEAD failure is retried, then alerted and completed by the next attempt. The config payload is limited to 48 KiB, which the 256 MB job can always inspect, and base64 PEM and YAML block scalars of RSA and EC keys are accepted.

Migration: an origin registered by an earlier version needs `isolated-origin recover` before its discard. Split a config payload larger than 48 KiB before publishing it.
