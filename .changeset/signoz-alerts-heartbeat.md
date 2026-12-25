---
"@portfolio/api": minor
"@portfolio/web": minor
"@portfolio/worker": minor
"@portfolio/db": minor
"@portfolio/telemetry": minor
---

Add the self-hosted SigNoz stack with versioned collector, ClickHouse and Keeper settings, schema migration and configurable retention (`SIGNOZ_RETENTION_TRACES_DAYS`/`METRICS_DAYS`/`LOGS_DAYS`, 1-90, defaults 7/30/14). It starts apart from the product, so a telemetry failure never stops or delays the API, worker, web or RUM gateway. Alert by e-mail on 15 conditions: SigNoz evaluates HTTP errors, latency, queues and RUM limits, and a host evaluator covers availability, backups, resources, restarts, certificates, erasure deadlines and the telemetry stack itself, with one message per failure, another for a problem that is new, comes back or turns critical while the alert is open, a daily reminder and a recovery notice. Latency and RUM rules need a minimum number of cases, and missing telemetry is reported too. Send the external heartbeat only while the database, API, backups and alert evaluation are healthy, without a database credential. Damaged evidence, or one with an impossible date, never counts as healthy: it raises an alert and holds the ping. The worker now exports `portfolio.queue.ready_oldest`, the age of the oldest ready job per consumed queue, read directly from the database. A gauge without a new measurement is no longer exported with its old value. Production Compose accepts only reviewed options, mounts and images, and networked containers cannot start before the host firewall loads.
