---
"@portfolio/web": minor
---

Publish Home, About, Experience, Projects and Contact in English and Portuguese on Vercel, as temporary static pages. After the Astro build, the Vercel build command runs `showcase/build.mjs`, which writes those ten pages, their stylesheet and the sitemap. The 404 page, the other assets, `robots.txt` and the redirects stay as Astro and Vercel deliver them, and preview deployments are still not indexed. The release images do not receive these pages, and the script is removed when the Astro pages replace them.
