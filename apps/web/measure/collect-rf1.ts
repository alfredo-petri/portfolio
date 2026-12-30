import lighthouse, { Audit, type Config, Gatherer } from "lighthouse"

import { openBrowser } from "./browser.ts"
import { type PageState, readPageState } from "./page-state.ts"
import type { Rf1Sample } from "./samples.ts"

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

/** One run in a new browser. The default settings are the mobile ones, with a simulated network. */
export const collectRf1 = async (
  id: string,
  run: number,
  requestedUrl: string
): Promise<Rf1Sample> => {
  const browser = await openBrowser()
  try {
    const result = await lighthouse(
      requestedUrl,
      { port: browser.port, output: "json", logLevel: "error" },
      CONFIG as Config
    )
    if (!result) throw new Error("Lighthouse returned nothing")
    const { lhr } = result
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
      performance: lhr.categories.performance?.score ?? null,
      accessibility: lhr.categories.accessibility?.score ?? null,
      cls: lhr.audits["cumulative-layout-shift"]?.numericValue ?? null,
      page: proof?.state ?? null,
    }
  } finally {
    await browser.close()
  }
}
