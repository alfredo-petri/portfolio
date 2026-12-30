import type { Page } from "@playwright/test"

import type { Deadline } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import type { Unmeasured } from "./samples.ts"
import { withoutHash } from "./script-origins.ts"
import type { ReceivedBody } from "./watch-scripts.ts"

export interface ExecutedScript {
  /** The file or the document that it came from. Empty for one that another script made. */
  readonly address: string
  /** In the page itself, and not in a frame of it. */
  readonly main: boolean
  /** Where it starts in its document, from 0. */
  readonly line: number
  readonly column: number
  readonly module: boolean
  /** Nothing when the browser did not give it back. */
  readonly text: string | undefined
  /**
   * How many times the engine entered it: 0 for one that the browser only read. It enters a module when
   * it links it, so for a module this is not yet its evaluation.
   */
  readonly times: number
  /** The world of the page or of the frame that it ran in. */
  readonly context: number
}

/** Far above every budget. A body that does not fit is not given back, and refuses the sample. */
const BODIES_LIMIT = 64 * 1024 * 1024

/** What runs apart from the page, where its debugger does not see. */
const WORKERS: Readonly<Record<string, Unmeasured>> = {
  worker: "worker",
  shared_worker: "shared worker",
  service_worker: "service worker",
}

/**
 * What the page ran: the debugger of the browser tells each script that it read, even if it left the
 * document at once, and the engine counts how many times it entered each one. The measurement reads the
 * page from a world of its own, so none of its code is taken for code of the page.
 */
export const watchExecution = async (page: Page) => {
  const session = await page.context().newCDPSession(page)
  const scripts: {
    id: string
    frame: string | undefined
    script: Omit<ExecutedScript, "main" | "text" | "times">
    text: Promise<string | undefined>
  }[] = []
  session.on("Debugger.scriptParsed", (event) => {
    const world = event.executionContextAuxData as
      | { isDefault?: boolean; frameId?: string }
      | undefined
    if (world?.isDefault !== true || event.scriptLanguage === "WebAssembly") return
    scripts.push({
      id: event.scriptId,
      frame: world.frameId,
      script: {
        // Not `url`, which a comment inside the script may change.
        address: event.embedderName ?? "",
        line: event.startLine,
        column: event.startColumn,
        module: event.isModule ?? false,
        context: event.executionContextId,
      },
      text: session.send("Debugger.getScriptSource", { scriptId: event.scriptId }).then(
        ({ scriptSource }) => scriptSource,
        () => undefined
      ),
    })
  })
  // Any kind of worker, even one that has already ended: the browser tells of the shared ones too.
  const workers = new Set<Unmeasured>()
  const browser = await page.context().browser()?.newBrowserCDPSession()
  if (!browser) throw new MeasurementError("the workers of the page cannot be seen")
  page.context().once("close", () => void browser.detach().catch(() => undefined))
  const { targetInfo: own } = await session.send("Target.getTargetInfo")
  browser.on("Target.targetCreated", ({ targetInfo }) => {
    const kind = WORKERS[targetInfo.type]
    if (kind && targetInfo.browserContextId === own.browserContextId) workers.add(kind)
  })
  await browser.send("Target.setDiscoverTargets", { discover: true })

  // Only the worlds of the page, and not an error that it handled after all.
  const worlds = new Set<number>()
  const errors = new Set<number>()
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const world = context.auxData as { isDefault?: boolean } | undefined
    if (world?.isDefault === true) worlds.add(context.id)
  })
  session.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    const { exceptionId, executionContextId } = exceptionDetails
    if (executionContextId === undefined || worlds.has(executionContextId)) errors.add(exceptionId)
  })
  session.on("Runtime.exceptionRevoked", ({ exceptionId }) => errors.delete(exceptionId))
  await session.send("Runtime.enable")

  // Every request for a script, in the order of the page, with what arrived for it.
  const requests: { readonly id: string; readonly address: string }[] = []
  const kept = new Set<string>()
  const sizes = new Map<string, number>()
  const bodies = new Map<string, Promise<Buffer | undefined>>()
  const read = async (requestId: string): Promise<Buffer | undefined> => {
    const { body, base64Encoded } = await session.send("Network.getResponseBody", { requestId })
    const found = Buffer.from(body, base64Encoded ? "base64" : "utf8")
    // The browser may give an empty one back while it asks for the same file again.
    return kept.has(requestId) || found.byteLength === (sizes.get(requestId) ?? 0)
      ? found
      : undefined
  }
  session.on("Network.requestWillBeSent", ({ requestId, request, type }) => {
    if (type === "Script") requests.push({ id: requestId, address: withoutHash(request.url) })
  })
  session.on("Network.requestServedFromCache", ({ requestId }) => kept.add(requestId))
  session.on("Network.responseReceived", ({ requestId, response }) => {
    if (response.fromDiskCache || response.fromPrefetchCache) kept.add(requestId)
  })
  session.on("Network.dataReceived", ({ requestId, dataLength }) => {
    sizes.set(requestId, (sizes.get(requestId) ?? 0) + dataLength)
  })
  session.on("Network.loadingFinished", ({ requestId }) => {
    if (requests.some(({ id }) => id === requestId)) {
      bodies.set(
        requestId,
        read(requestId).catch(() => undefined)
      )
    }
  })
  await session.send("Network.enable")
  // Kept apart from the page, which forgets the body of a file that it asks for again.
  await session.send("Network.configureDurableMessages", {
    maxTotalBufferSize: BODIES_LIMIT,
    maxResourceBufferSize: BODIES_LIMIT,
  })
  // Requests answered by one would not be seen. Playwright blocks them with a script in the page.
  await session.send("Network.setBypassServiceWorker", { bypass: true })
  await session.send("Profiler.enable")
  await session.send("Profiler.startPreciseCoverage", { callCount: true, detailed: false })
  await session.send("Debugger.enable")
  await session.send("Debugger.setSkipAllPauses", { skip: true })

  return {
    count: () => scripts.length,
    /** Runs in the page, serialized, so it must not reference anything outside its own body. */
    evaluate: async <T, A extends readonly unknown[]>(
      run: (...values: A) => T | Promise<T>,
      ...values: A
    ): Promise<T> => {
      const { frameTree } = await session.send("Page.getFrameTree")
      const { executionContextId } = await session.send("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: "measurement",
      })
      const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", {
        functionDeclaration: run.toString(),
        arguments: values.map((value) => ({ value })),
        executionContextId,
        awaitPromise: true,
        returnByValue: true,
      })
      if (exceptionDetails) {
        // Not what it says, which may have something of the page.
        throw new MeasurementError("the page could not be read")
      }
      return result.value as T
    },
    workers: async (): Promise<Unmeasured[]> => {
      // Every one that was created before this question comes before its answer.
      await browser.send("Target.getTargets")
      return [...workers].sort()
    },
    /** What arrived in full for one of the requests for an address, counted from 0. */
    received: async (address: string, turn: number): Promise<ReceivedBody | undefined> => {
      const id = requests.filter((request) => request.address === withoutHash(address))[turn]?.id
      const body = id === undefined ? undefined : await bodies.get(id)
      return id === undefined || !body ? undefined : { body, kept: kept.has(id) }
    },
    /**
     * Whether a module that the page already has ended well. The page has a single one for each address,
     * so this asks for nothing and runs nothing again. Only for the end, when all the rest is read.
     */
    ended: async (context: number, address: string, deadline: Deadline): Promise<boolean> => {
      const asking = session.send("Runtime.callFunctionOn", {
        functionDeclaration:
          "async (address) => { try { await import(address); return true } catch { return false } }",
        arguments: [{ value: address }],
        executionContextId: context,
        awaitPromise: true,
        returnByValue: true,
      })
      const answer = await deadline.within(asking.catch(() => undefined))
      return answer?.result.value === true
    },
    /** Whether something of the page failed and nothing handled it, without what it said. */
    failed: (): boolean => errors.size > 0,
    executed: async (deadline: Deadline): Promise<ExecutedScript[]> => {
      const { frameTree } = await session.send("Page.getFrameTree")
      // One that the browser reads after this has no count, and is as late as one after the visit.
      const read = [...scripts]
      const { result } = await session.send("Profiler.takePreciseCoverage")
      // The first function of a script is the script itself, from its start.
      const times = new Map(
        result.map(({ scriptId, functions }) => [scriptId, functions[0]?.ranges[0]?.count ?? 0])
      )
      return Promise.all(
        read.map(async ({ id, frame, script, text }) => ({
          ...script,
          main: frame === frameTree.frame.id,
          times: times.get(id) ?? 0,
          text: await deadline.within(text),
        }))
      )
    },
  }
}
