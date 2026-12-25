---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/web": minor
"@portfolio/rum-gateway": minor
---

Close the P3o review follow-ups in the slot orchestrator. A ready target of a failed promotion stays on the air whenever the previous slot is not ready, also when another container appeared in its slot. Undoing a switch that never reloaded Nginx is refused with `recovery_required` when the reload would take a neighbour off the air, and a neighbour that served at the start of `promote`, `rollback` or `retire` and is down at the end is reported in `unavailable` and alerted, also when the operation fails. `recover()` returns `alert` and raises `service-unavailable` when it fails with a service down.

Add the operator CLI (`node infra/deploy/cli.mts`) with `status`, `init`, `promote`, `rollback`, `retire` and `recover`. Every command runs under the deployment lock, prints redacted JSON and exits with a documented code: `0` only when the affected services answer, `1` on failure, `2` on wrong usage, `3` when the operation ended with a service down, an alert or an overdue slot, and `75` when another operation holds the lock. Slot containers are now described by the production Compose file itself, including restart policy, CPU and memory limits, log rotation and multiple networks, and any option that cannot be expressed is refused. The host Nginx adapter identifies the Portfolio instance by master, configuration file, PID namespace and control group, so other Nginx instances are never counted or signalled. The first installation records the real container IDs and digests and never overwrites an existing state. Production use still depends on slot labels in Compose, the start policy of `portfolio.service` and the `retire` timer.
