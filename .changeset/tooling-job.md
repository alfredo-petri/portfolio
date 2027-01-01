---
"@portfolio/web": patch
---

Run the `tooling` test project in its own Product CI job instead of sharing `fast`. The 10-minute limit, concurrency 1, test identities and the reserved runbook slices stay as they are; `fast` keeps `functional`, `dom` and `process`. The tests that only the Product CI runs stay in the plan and remain owned by `tooling`, so a missing or skipped result still fails the final check.
