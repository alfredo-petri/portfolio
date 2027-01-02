import { type BrowserContext, expect, test as base } from "@playwright/test"

import {
  describePage,
  PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION,
  PLAYWRIGHT_PAGE_ANNOTATION,
} from "./playwright-proof"

const PAGE_TIMEOUT_MS = 1_000

/** The last page that is still open, also in a context that the test made. One that does not answer stays unknown. */
const openPage = async (context: BrowserContext): Promise<string> => {
  const contexts = context.browser()?.contexts() ?? [context]
  const page = contexts
    .flatMap((one) => one.pages())
    .filter((one) => one.url() !== "about:blank")
    .at(-1)
  if (!page) return describePage({ url: "", language: "", theme: "" })
  const state = page.evaluate(() => {
    const { documentElement: root } = document
    const scheme = getComputedStyle(root).colorScheme
    const isSystemDark = matchMedia("(prefers-color-scheme: dark)").matches
    const theme = ["light", "dark"].includes(scheme) ? scheme : isSystemDark ? "dark" : "light"
    return { language: root.lang, theme }
  })
  const limit = new Promise<undefined>((done) => {
    setTimeout(done, PAGE_TIMEOUT_MS)
  })
  const read = await Promise.race([state.catch(() => undefined), limit])
  return describePage({ url: page.url(), ...(read ?? { language: "", theme: "" }) })
}

// Every spec imports this test, never the base package directly. The automatic fixture records the
// browserName actually resolved for this test (including test.use overrides) before the test body
// starts, so a statically skipped test cannot obtain a proof it never ran.
export const test = base.extend<{ effectiveBrowserProof: null }>({
  // The island says only once that it took over from the head script, maybe before a test asks.
  context: async ({ context }, use, testInfo) => {
    await context.addInitScript(() => {
      const mark = () => Reflect.set(window, "themeHydrated", true)
      document.addEventListener("theme:hydrated", mark, { once: true })
    })
    await use(context)
    // The CI only keeps words of closed lists about a failure, and the page is still open here.
    if (testInfo.status === testInfo.expectedStatus) return
    testInfo.annotations.push({
      type: PLAYWRIGHT_PAGE_ANNOTATION,
      description: await openPage(context),
    })
  },
  effectiveBrowserProof: [
    async ({ browserName }, use, testInfo) => {
      testInfo.annotations.push({
        type: PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION,
        description: browserName,
      })
      await use(null)
    },
    { auto: true },
  ],
})

export { expect }
