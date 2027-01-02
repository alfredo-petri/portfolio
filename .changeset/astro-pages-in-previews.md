---
"@portfolio/web": patch
---

Let the Vercel deployment of a pull request show chosen pages in Astro. `showcase/build.mjs` has an explicit list of routes, `ASTRO_ROUTES`, that keep what Astro built, only with `VERCEL_ENV=preview`. It starts empty, so nothing changes yet: each page adds its own routes, one for each language. Production, and a build that does not say its environment, still have the ten temporary pages, byte by byte. A route that is unknown, repeated or without an Astro page stops the build before it writes anything, in every environment.
