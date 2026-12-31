import type { Page } from "@playwright/test"

/** Only "held" means that the test decides when the request goes on. */
export type Arrival = "held" | "not intercepted" | "not requested"

/**
 * Holds one request until `release()`. A second route watches the exact address: Playwright asks the
 * last route first, so the watcher only sees a request that `matches` let pass. Each handler tells
 * which one it was before it waits, and both wait, so the page looks the same in the two cases.
 */
export const holdRequest = async (
  page: Page,
  target: string,
  matches: (url: URL) => boolean = ({ pathname }) => pathname === target
) => {
  const { promise: arrived, resolve: arrive } = Promise.withResolvers<Arrival>()
  const { promise: released, resolve: release } = Promise.withResolvers<undefined>()
  const hold = async (url: (url: URL) => boolean, arrival: Arrival) =>
    page.route(url, async (route) => {
      arrive(arrival)
      await released
      await route.continue()
    })
  await hold(({ pathname }) => pathname === target, "not intercepted")
  await hold(matches, "held")
  return {
    /** Settles as soon as a handler runs; the limit is only for a page that never asks for it. */
    arrival: async (timeoutMs = 10_000): Promise<Arrival> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<Arrival>((resolve) => {
        timer = setTimeout(() => resolve("not requested"), timeoutMs)
      })
      try {
        return await Promise.race([arrived, limit])
      } finally {
        clearTimeout(timer)
      }
    },
    release: () => release(undefined),
  }
}
