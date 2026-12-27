---
"@portfolio/db": patch
---

Fix the provision-cluster integration test log capture race: it now synchronizes deterministically with a unique SQL marker emitted after the failed `ALTER ROLE`, bounds the wait, and validates that the marker is present in the complete capture before asserting anything about the log. Timeout, early exit or a log-reader failure rejects with a fixed safe diagnostic instead of returning partial logs or echoing captured content.
