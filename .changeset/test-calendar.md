---
"@portfolio/operations": patch
"@portfolio/web": patch
---

Keep the operations Compose backup test independent of the UTC calendar by deriving the expected remote manifests from the published backup day (daily plus Sunday weekly and month-end monthly copies, including UTC midnight rollover) with a date-based unit test, and stabilize the release E2E process-group cleanup when a process becomes a zombie during the `/proc` scan.
