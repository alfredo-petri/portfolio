import { arch, cpus, platform, totalmem } from "node:os"

import { launchBrowser } from "./browser.ts"
import { collectRf1 } from "./collect-rf1.ts"
import { collectRf2 } from "./collect-rf2.ts"
import { type Plan, RUNS, type Scenario } from "./plan.ts"
import type { Rf1Sample, Rf2Sample } from "./samples.ts"

export interface Samples {
  readonly rf1: readonly Rf1Sample[]
  readonly rf2: readonly Rf2Sample[]
  /** What the numbers depend on, without the name or the address of the machine. */
  readonly environment: Readonly<Record<string, string>>
}

/** A failure is a sample that is missing, which the judge reports; the others still run. */
const attempt = async <T>(name: string, collect: () => Promise<T>): Promise<T[]> => {
  try {
    const sample = await collect()
    console.log(`measured ${name}`)
    return [sample]
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

/** Every sample of the plan, one at a time, so that none competes for the processor. */
export const collectSamples = async (
  plan: Plan,
  urlOf: (scenario: Scenario) => string
): Promise<Samples> => {
  const rf1: Rf1Sample[] = []
  for (let run = 1; run <= RUNS; run++) {
    for (const scenario of plan.rf1) {
      const collect = () => collectRf1(scenario.id, run, urlOf(scenario))
      rf1.push(...(await attempt(`RF1 ${scenario.id} run ${run}`, collect)))
    }
  }
  const rf2: Rf2Sample[] = []
  const browser = await launchBrowser()
  const version = browser.version()
  try {
    for (const scenario of plan.rf2) {
      const { id, theme, expected } = scenario
      const collect = () => collectRf2(browser, id, urlOf(scenario), theme, expected.islands)
      rf2.push(...(await attempt(`RF2 ${id}`, collect)))
    }
  } finally {
    await browser.close()
  }
  return {
    rf1,
    rf2,
    environment: {
      Lighthouse: [...new Set(rf1.map(({ lighthouse }) => lighthouse))].join(", "),
      Chromium: version,
      Method: "mobile, simulated network, a new browser for each run",
      Machine: `${platform()} ${arch()}, ${cpus().length} × ${cpus()[0]?.model ?? "unknown"}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}`,
    },
  }
}
