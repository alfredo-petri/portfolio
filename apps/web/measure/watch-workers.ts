import type { Page } from "@playwright/test"

import { MeasurementError } from "./failures.ts"
import type { Unmeasured } from "./samples.ts"

/** What runs apart from the page, where its debugger does not see. */
const WORKERS: Readonly<Record<string, Unmeasured>> = {
  worker: "worker",
  shared_worker: "shared worker",
  service_worker: "service worker",
}

/** Any kind of worker that starts from now on, even one that ends: the browser tells of the shared ones too. */
export const watchWorkers = async (page: Page) => {
  const workers = new Set<Unmeasured>()
  const session = await page.context().newCDPSession(page)
  const browser = await page.context().browser()?.newBrowserCDPSession()
  if (!browser) throw new MeasurementError("the workers of the page cannot be seen")
  page.context().once("close", () => void browser.detach().catch(() => undefined))
  const { targetInfo: own } = await session.send("Target.getTargetInfo")
  browser.on("Target.targetCreated", ({ targetInfo }) => {
    const kind = WORKERS[targetInfo.type]
    if (kind && targetInfo.browserContextId === own.browserContextId) workers.add(kind)
  })
  await browser.send("Target.setDiscoverTargets", { discover: true })
  return async (): Promise<Unmeasured[]> => {
    // Every one that was created before this question comes before its answer.
    await browser.send("Target.getTargets")
    return [...workers].sort()
  }
}
