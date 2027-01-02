---
"@portfolio/web": minor
---

Serve the brand fonts on the provisional pages on Vercel. The build copies the variable Geist Sans and Geist Mono, Latin only, from the packages the Astro pages already use, with a hash in the file name, a one-year cache and the OFL license next to them. It stops if the packages are missing. Only the Sans is preloaded, and a font that misses the first paint is not swapped in later, so the text never moves. The menu keeps one line on common phone widths.

E-mail channels now accept only a plain address, without encoded characters, lists or parameters.
