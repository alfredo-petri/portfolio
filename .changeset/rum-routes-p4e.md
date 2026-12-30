---
"@portfolio/rum-gateway": minor
---

Expand the closed `page.route` allowlist of the RUM gateway for both `web_vitals` and `js_error` spans. The gateway now accepts the 12 new literals `about_en`, `about_pt_br`, `experience_en`, `experience_pt_br`, `projects_en`, `projects_pt_br`, `blog_en`, `blog_pt_br`, `blog_post_en`, `blog_post_pt_br`, `contact_en` and `contact_pt_br` alongside the three legacy literals `home_en`, `home_pt_br` and `not_found`. The closed envelope, limits, attribute types, version/SHA pair rules and export behavior are unchanged, and the browser client keeps emitting only the legacy literals until P4i. Raw paths, slugs, searches, filters and unknown route values are still rejected with the generic `400` response and are never echoed, logged or exported.
