---
"@portfolio/db": patch
---

Fix a race in the backup and restore drill (CA22). The script now creates the output files of the snapshot session before starting it, so polling them no longer prints `No such file or directory` when the background session is scheduled late. Failures of the session are still reported and cleaned up as before.
