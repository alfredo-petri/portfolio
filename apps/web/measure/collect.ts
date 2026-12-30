import { arch, cpus, platform, totalmem } from "node:os"

import { launchBrowser } from "./browser.ts"
import { collectRf1 } from "./collect-rf1.ts"
import { collectRf2 } from "./collect-rf2.ts"
import { collectRum } from "./collect-rum.ts"
import { untilAborted } from "./deadline.ts"
import { type Plan, RUNS, type Scenario } from "./plan.ts"
import type { Rf1Sample, Rf2Sample, RumProof } from "./samples.ts"

export interface Samples {
  readonly rf1: readonly Rf1Sample[]
  readonly rf2: readonly Rf2Sample[]
  readonly rum: readonly RumProof[]
  /** What the numbers depend on, without the name or the address of the machine. */
  readonly environment: Readonly<Record<string, string>>
}

/** What reads each sample. A test gives others, which need no browser. */
export const COLLECTORS = { launchBrowser, collectRf1, collectRf2, collectRum }

/**
 * Every sample of the plan, one at a time, so that none competes for the processor. The RUM is proven
 * last, in visits of its own, which no sample sees. An interruption ends the sample that is being read
 * and starts no other.
 */
export const collectSamples = async (
  plan: Plan,
  urlOf: (scenario: Scenario) => string,
  signal?: AbortSignal,
  collectors: typeof COLLECTORS = COLLECTORS
): Promise<Samples> => {
  /** A failure is a sample that is missing, which the judge reports; the others still run. */
  const attempt = async <T>(name: string, collect: () => Promise<T>): Promise<T[]> => {
    if (signal?.aborted) throw new Error("the measurement was interrupted")
    try {
      const sample = await collect()
      console.log(`measured ${name}`)
      return [sample]
    } catch (error) {
      if (signal?.aborted) throw error
      console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  const rf1: Rf1Sample[] = []
  for (let run = 1; run <= RUNS; run++) {
    for (const scenario of plan.rf1) {
      const collect = () => collectors.collectRf1(scenario.id, run, urlOf(scenario), signal)
      rf1.push(...(await attempt(`RF1 ${scenario.id} run ${run}`, collect)))
    }
  }
  const rf2: Rf2Sample[] = []
  const rum: RumProof[] = []
  if (signal?.aborted) throw new Error("the measurement was interrupted")
  const launching = collectors.launchBrowser()
  const browser = await untilAborted(signal, launching).catch(async (error: unknown) => {
    // Playwright cannot give up a launch, which has a limit of its own, so it is closed once it ends.
    await launching.then((late) => late.close()).catch(() => undefined)
    throw error
  })
  const version = browser.version()
  try {
    for (const scenario of plan.rf2) {
      const { id, theme, expected } = scenario
      const collect = () =>
        collectors.collectRf2(
          browser,
          id,
          urlOf(scenario),
          theme,
          expected.islands,
          undefined,
          signal
        )
      rf2.push(...(await attempt(`RF2 ${id}`, collect)))
    }
    for (const scenario of plan.rf1) {
      const collect = () => collectors.collectRum(browser, scenario.id, urlOf(scenario), signal)
      rum.push(...(await attempt(`RUM ${scenario.id}`, collect)))
    }
  } finally {
    await browser.close()
  }
  return {
    rf1,
    rf2,
    rum,
    environment: {
      Lighthouse: [...new Set(rf1.map(({ lighthouse }) => lighthouse))].join(", "),
      Chromium: version,
      Method: "mobile, simulated network, a new browser for each run",
      Machine: `${platform()} ${arch()}, ${cpus().length} × ${cpus()[0]?.model ?? "unknown"}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}`,
    },
  }
}
