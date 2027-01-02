---
"@portfolio/web": minor
---

Show the alpine landscape on the home of the Astro pages, in both languages, with the same drawing, crop and colors as the provisional pages.

- **Theme:** the scene changes between day and night with the page. Without a saved choice it follows the system, also without JavaScript or when the theme script fails.
- **Layout:** it comes right after the title, goes from edge to edge up to 1440 px and has its space reserved, so nothing moves while the page loads. At 320 px it crops the sides without sideways scrolling.
- **Access:** it is decoration only, hidden from screen readers and from print.

The drawing is part of the HTML and adds no script or request: about 7 KB to each home and 3 KB to the shared stylesheet, compressed.
