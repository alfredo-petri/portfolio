---
"@portfolio/web": patch
---

Register every public page by ID, with its English and Portuguese paths, and validate the versioned site content when the build starts. Navigation, the language switcher, `hreflang` links and the sitemap now read the same list of published pages, so a page without a version in one language is never linked or announced there. The Node build records that list for the server, which refuses to start without it. There is no visible change yet: the content files are empty and the home pages keep their current HTML.
