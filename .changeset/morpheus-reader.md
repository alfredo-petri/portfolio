---
"@portfolio/web": minor
---

Switch the documentation reader tooling to Morpheus v0.6.0, pinned by commit, and rename its manifest key, cache directory and environment variable to Morpheus, with no aliases. Run `pnpm docs:setup` again to populate `.cache/morpheus`; local scripts using the previous environment variable must adopt `MORPHEUS_DIR`.
