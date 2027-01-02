---
"@portfolio/web": patch
---

Give each web build of the tests its own Astro cache. Builds that ran at the same time shared `node_modules/.astro`, where one replaced the optimized dependencies of another, and a test could fail with `ENOTEMPTY` instead of the result that it checks. A disposable copy of the app now has a `node_modules` of its own with a link to each package, and a build of the checkout itself uses a test configuration that only changes `cacheDir`. The Astro configuration of the product, the time limits and the number of parallel tests do not change.
