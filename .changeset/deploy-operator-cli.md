---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/web": minor
"@portfolio/rum-gateway": minor
---

Close the P3o review follow-ups in the slot orchestrator. A ready target of a failed promotion stays on the air whenever the previous slot is not ready, also when another container appeared in its slot. Undoing a switch that never reloaded Nginx is refused with `recovery_required` when the reload would take a neighbour off the air, and a neighbour that served at the start of `promote`, `rollback` or `retire` and is down at the end is reported in `unavailable` and alerted, also when the operation fails. `recover()` returns `alert` and raises `service-unavailable` when it fails with a service down.
