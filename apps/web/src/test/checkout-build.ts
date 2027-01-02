export const astroCacheOf = (outDir: string) => `${outDir}.cache`

/**
 * `astro build` of the checkout itself, with a cache of its own next to `outDir`. By default, every
 * build uses node_modules/.astro and replaces the files of another that runs at the same time.
 * Keep `outDir` below node_modules/.cache: Tailwind reads the other folders of the app.
 */
export const checkoutBuild = (outDir: string) => ({
  args: ["build", "--config", "test/fixtures/own-cache.ts", "--outDir", outDir],
  env: { TEST_ASTRO_CACHE_DIR: astroCacheOf(outDir) },
})
