---
"@portfolio/operations": minor
---

Isolated origins are only discarded with proof. The state now records the birth time and a content fingerprint of the origin (a directory recreated with the same inode is refused), reaches the disk before the origin is renamed, and an absent origin without a recorded identity, or whose volume is not mounted, is never reported as discarded. A volume mounted by another process, a running or killed PostgreSQL, a link of the active database that leads nowhere and a tree that the job cannot remove completely are refused before anything is deleted.
