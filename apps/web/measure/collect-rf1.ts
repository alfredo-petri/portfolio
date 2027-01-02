import lighthouse, { Audit, type Config, Gatherer } from "lighthouse"

import { openBrowser } from "./browser.ts"
import { untilAborted } from "./deadline.ts"
import { failureOf, isClosed, MeasurementError } from "./failures.ts"
import { type Metrics, metricsOf } from "./metrics.ts"
import { type PageState, readPageState } from "./page-state.ts"
import type { Rf1Capture } from "./samples.ts"
import { scoreOf } from "./scores.ts"

const PROOF = "page-state"

/** Reads the page at the end of the navigation that Lighthouse measured, not in another one. */
class PageStateGatherer extends Gatherer {
  override meta = { supportedModes: ["navigation" as const] }

  // The types only know the artifacts of Lighthouse itself.
  override getArtifact({ driver }: Parameters<Gatherer["getArtifact"]>[0]): Promise<never> {
    return driver.executionContext.evaluate(readPageState, { args: [] }) as Promise<never>
  }
}

/** Lighthouse only collects what an audit asks for, so this one asks and passes it on. */
class PageStateAudit extends Audit {
  static override get meta() {
    return {
      id: PROOF,
      title: "The measured page",
      failureTitle: "The measured page",
      description: "What the page showed when it was measured.",
      requiredArtifacts: ["PageState" as never],
    }
  }

  static override audit(artifacts: unknown) {
    const { PageState: state } = artifacts as { PageState: PageState }
    return { score: 1, details: { type: "debugdata" as const, state } }
  }
}

const CONFIG = {
  extends: "lighthouse:default",
  artifacts: [{ id: "PageState", gatherer: { instance: new PageStateGatherer() as never } }],
  audits: [{ implementation: PageStateAudit }],
  categories: {
    [PROOF]: { title: "The measured page", auditRefs: [{ id: PROOF, weight: 1 }] },
  },
  settings: { onlyCategories: ["performance", "accessibility", PROOF] },
} satisfies Config

/** What Lighthouse was still waiting for when its browser was closed. Nobody else listens to it. */
const ignoreClosed = (error: unknown): void => {
  if (!isClosed(error)) throw new MeasurementError(failureOf(error))
}

/**
 * One run in a new browser. The default settings are the mobile ones, with a simulated network. `tell` has the
 * metrics of the same report, also when the sample is refused after it. They are not a part of the sample.
 */
export const collectRf1 = async (
  id: string,
  run: number,
  requestedUrl: string,
  signal?: AbortSignal,
  tell?: (metrics: Metrics) => void
): Promise<Rf1Capture> => {
  const browser = await openBrowser(signal)
  try {
    const result = await untilAborted(
      signal,
      lighthouse(
        requestedUrl,
        { port: browser.port, output: "json", logLevel: "silent" },
        CONFIG as Config
      )
    )
    if (!result) throw new MeasurementError("Lighthouse returned nothing")
    const { lhr } = result
    try {
      // Before the scores are read, because they may refuse the sample.
      tell?.(metricsOf(lhr.categories.performance, lhr.audits))
    } catch {
      // They only describe the sample, which goes on as it is.
    }
    const proof = lhr.audits[PROOF]?.details as { state?: PageState } | undefined
    return {
      id,
      run,
      lighthouse: lhr.lighthouseVersion,
      browser: lhr.environment.hostUserAgent,
      formFactor: lhr.configSettings.formFactor,
      requestedUrl: lhr.requestedUrl ?? "",
      finalUrl: lhr.finalDisplayedUrl,
      error: lhr.runtimeError?.code ?? null,
      performance: scoreOf("performance", lhr.categories.performance, lhr.audits),
      accessibility: scoreOf("accessibility", lhr.categories.accessibility, lhr.audits),
      cls: lhr.audits["cumulative-layout-shift"]?.numericValue ?? null,
      page: proof?.state ?? null,
    }
  } finally {
    // Otherwise it would end the process before everything that was started is stopped.
    if (signal?.aborted) process.on("unhandledRejection", ignoreClosed)
    await browser.close()
  }
}
