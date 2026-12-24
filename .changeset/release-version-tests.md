---
"@portfolio/api": patch
"@portfolio/rum-gateway": patch
"@portfolio/web": patch
"@portfolio/worker": patch
"@portfolio/access": patch
"@portfolio/contact": patch
"@portfolio/db": patch
"@portfolio/operations": patch
"@portfolio/runtime-config": patch
"@portfolio/shared-kernel": patch
"@portfolio/telemetry": patch
"@portfolio/unix-socket": patch
---

Keep the release descriptor tests independent from the current product version. They now derive the expected version from the root `package.json`, so `verify-build`, divergent-version refusals, suffix cases and the elevated web metadata check keep passing after `release:version` bumps the product manifest. The documentation reader guard now ignores tracked files removed from the working tree when `release:version` consumes changesets.
