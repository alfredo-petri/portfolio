---
"@portfolio/web": patch
"@portfolio/api": patch
---

Close the release E2E review follow-ups. `scripts/release-e2e.mts` runs Playwright with an asynchronous `spawn` in its own process group instead of blocking `spawnSync`, forwards `SIGINT`, `SIGTERM` and `SIGHUP` received by the process (including group signals) to the Playwright group, kills a child that ignores the signal with `SIGKILL` after a 5-second grace period, stops the stack once and exits 130/143/129 without residue while keeping Playwright failures red. `startNginx` retries a single time, matching the documented limit, on both `address already in use` and `port is already allocated`, allocating new ports and removing the failed container, while other errors fail immediately. The Nginx compression tests require `text/plain` in `gzip_types` with a removing mutation and exercise public `text/plain` compression above 1024 bytes plus private `text/plain` without compression in real Nginx.
