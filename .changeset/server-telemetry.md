---
"@portfolio/api": minor
"@portfolio/worker": minor
"@portfolio/telemetry": minor
---

Export logs over OTLP next to traces and metrics, to `/v1/logs` of the same `OTEL_EXPORTER_OTLP_ENDPOINT`. Only a closed list of attributes leaves the process, in spans, events, links, metrics and logs; addresses, URLs, IDs, exception messages, trace state and free text are removed first, and log messages stay in the standard output. `TRACE_SAMPLE_RATIO` now takes effect: the API decides per request, regardless of the client's `traceparent` flag, and jobs follow that decision. Resources also carry `vcs.revision` (from `SERVICE_COMMIT_SHA`) and an ephemeral `service.instance.id`. A slow or unavailable collector no longer delays the shutdown beyond 400 ms, and is reported once as `telemetry.export-failed`. The worker logs and counts jobs discarded while waiting for a slot (`job.discarded`, `portfolio.job.discarded`), reports how many erasure requests have used up their attempts while still pending (`portfolio.erasure.exhausted_pending`, without IDs) and keeps `contact.notify` jobs on failed returns during shutdown through pg-boss `perJobResults`. Stored job errors for `contact.notify` and `operations.purge` are reduced to a safe name and code, and `job.failed` carries a safe `error_code`. Dashboards that read span attributes outside the list must be updated.
