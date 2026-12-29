import { expect, test as base } from "@playwright/test"

import { PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION } from "./playwright-proof"

// Every spec imports this test, never the base package directly. The automatic fixture records the
// browserName actually resolved for this test (including test.use overrides) before the test body
// starts, so a statically skipped test cannot obtain a proof it never ran.
export const test = base.extend<{ effectiveBrowserProof: null }>({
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
