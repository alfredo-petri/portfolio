import { arch, cpus, platform, totalmem } from "node:os"

import { launchBrowser } from "./browser.ts"
import { collectRf1 } from "./collect-rf1.ts"
import { collectRf2 } from "./collect-rf2.ts"
import { collectRum } from "./collect-rum.ts"
import { untilAborted } from "./deadline.ts"
import {
  type Environment,
  METHOD,
  processorOf,
  publicEnvironment,
  publicRf1,
  publicRf2,
  publicRum,
} from "./evidence.ts"
import { failureOf, MeasurementError } from "./failures.ts"
import { type Metrics, metricsLine } from "./metrics.ts"
import { type Plan, rumScenarios, RUNS, type Scenario } from "./plan.ts"
import type { Rf1Sample, Rf2Sample, RumProof } from "./samples.ts"

export interface Samples {
  readonly rf1: readonly Rf1Sample[]
  readonly rf2: readonly Rf2Sample[]
  readonly rum: readonly RumProof[]
  /** What the numbers depend on, without the name or the address of the machine. */
  readonly environment: Environment
}

/** What reads each sample. A test gives others, which need no browser. */
export const COLLECTORS = { launchBrowser, collectRf1, collectRf2, collectRum }

/**
 * Every sample of the plan, one at a time, so that none competes for the processor. The RUM is proven
 * last, in visits of its own, which no sample sees. An interruption ends the sample that is being read
 * and starts no other. Whatever comes out of here, also of a failure, passes through evidence.ts,
 * failures.ts or metrics.ts first.
 */
export const collectSamples = async (
  plan: Plan,
  urlOf: (scenario: Scenario) => string,
  signal?: AbortSignal,
  collectors: typeof COLLECTORS = COLLECTORS
): Promise<Samples> => {
  /** A failure is a sample that is missing, which the judge reports; the others still run. */
  const attempt = async <T>(name: string, collect: () => Promise<T>): Promise<T[]> => {
    if (signal?.aborted) throw new MeasurementError("the measurement was interrupted")
    try {
      const sample = await collect()
      console.log(`measured ${name}`)
      return [sample]
    } catch (error) {
      if (signal?.aborted) throw error
      console.error(`${name}: ${failureOf(error)}`)
      return []
    }
  }

  const rf1: Rf1Sample[] = []
  for (let run = 1; run <= RUNS; run++) {
    for (const scenario of plan.rf1) {
      const url = urlOf(scenario)
      const name = `RF1 ${scenario.id} run ${run}`
      let metrics: Metrics | undefined
      const tell = (found: Metrics) => {
        metrics = found
      }
      const collect = async () =>
        publicRf1(await collectors.collectRf1(scenario.id, run, url, signal, tell), scenario, url)
      const samples = await attempt(name, collect)
      rf1.push(...samples)
      // Only for the log, also of a sample that was refused, and never of one that was interrupted.
      try {
        const line = metricsLine(name, metrics, samples[0]?.performance?.points)
        if (!signal?.aborted) console.log(line)
      } catch {
        // What cannot be written changes nothing of the measurement.
      }
    }
  }
  const rf2: Rf2Sample[] = []
  const rum: RumProof[] = []
  if (signal?.aborted) throw new MeasurementError("the measurement was interrupted")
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
      const url = urlOf(scenario)
      const collect = async () =>
        publicRf2(
          await collectors.collectRf2(browser, id, url, theme, expected.islands, undefined, signal),
          scenario,
          url
        )
      rf2.push(...(await attempt(`RF2 ${id}`, collect)))
    }
    for (const scenario of rumScenarios(plan)) {
      const { id, theme, profile } = scenario
      const url = urlOf(scenario)
      const collect = async () =>
        publicRum(
          await collectors.collectRum(browser, id, url, theme, profile, signal),
          scenario,
          url
        )
      rum.push(...(await attempt(`RUM ${id}`, collect)))
    }
  } finally {
    await browser.close()
  }
  return {
    rf1,
    rf2,
    rum,
    environment: publicEnvironment({
      Lighthouse: rf1[0]?.lighthouse,
      Chromium: version,
      Method: METHOD,
      Machine: `${platform()} ${arch()}, ${cpus().length} × ${processorOf(cpus()[0]?.model)}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}`,
    }),
  }
}
