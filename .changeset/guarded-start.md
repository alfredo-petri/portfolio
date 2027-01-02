---
"@portfolio/operations": minor
---

Give every start and reload of the production unit a deadline and a record that survives a crash. `release-images.sh up` now hands the run to `start-guard.py`, which writes `/var/lib/portfolio/start-guard/attempt.json` to the disk before the first request that may change something in Docker. Only a confirmed start removes it: every client answered, the eight services are healthy, one database is on the volume and nothing else is. While the record is there, a start, a reload, a boot or another unit that needs the stack is refused with status 76 and without a call to Docker, and stopping still works. The guard ends by itself within 290 seconds, and keeps enough time to stop an unexpected container and, if that fails, the database, whatever the start did.

The operator reads the record with `start-guard.py status` and clears it with `start-guard.py reconcile <attempt>`. That needs a proof: another boot, or the answer of Docker to every request. Each reconciliation leaves its own audit file. There is no way to force it.

The restoration runbook asks the guard before it closes the stack, before it records the switch or opens the stack, and before it goes back to the origin. Any answer but 0 stops it before its first effect, also when a step is repeated.

Migration: install `release-images.sh`, `start-guard.py`, `frozen-config.py`, `postgres-volume.sh`, `postgres-lock.sh`, `portfolio.service`, `tmpfiles.d/portfolio.conf` and the runbook together, from one version, without a restoration in progress and without a pending record. The host needs Python 3 and a Docker address that is a local Unix socket. Never go back to an earlier guard while a record is pending, because it does not read it. Production use stays blocked until the unit, the preparation and the runbook resolve the same configuration.
