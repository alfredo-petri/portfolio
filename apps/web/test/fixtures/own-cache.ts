import config from "../../astro.config.ts"

// The command of Astro has no option for its cache, so the test gives this file to --config.
const cacheDir = process.env.TEST_ASTRO_CACHE_DIR
if (!cacheDir) throw new Error("The test needs a cache folder")

export default { ...config, cacheDir }
