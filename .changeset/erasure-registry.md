---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/contact": minor
"@portfolio/db": minor
---

Register every erasure request in the new `app.erasure_registry` table, without personal data. Each request has one row per organization and operation, written in the same transaction as its effect: `pending`, then `done` or `denied`. The `sequence` of the rows follows the order of the commits, so a later export can tell what it already covers. The worker now recovers confirmed erasures that lost their job: when the shutdown deadline expired and the queue failed to take a waiting job back, the job was completed without running and the erasure stayed pending forever. Those erasures are queued again at startup and every minute, once across workers. An erasure that used up its three attempts is not retried, and its dead letter is now kept for 10 years. Migration: run `pnpm db:migrate`, which registers the existing erasures of a 0.4.2 database; it waits for transactions in progress and briefly holds new contact submissions and erasure requests.
