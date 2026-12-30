import type { Page } from "@playwright/test"

import type { Deadline } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import type { Unmeasured } from "./samples.ts"
import { withoutHash } from "./script-origins.ts"
import type { ReceivedBody } from "./watch-scripts.ts"

export interface ExecutedScript {
  /** The file or the document that it came from. Empty for one that another script made. */
  readonly address: string
  /** The address of the frame that ran it, or nothing for the page itself. */
  readonly frame: string | null
  /** Where it starts in its document, from 0. */
  readonly line: number
  readonly column: number
  readonly module: boolean
  /** Nothing when the browser did not give it back. */
  readonly text: string | undefined
  /** How many times the engine began to evaluate it: 0 for one that the browser only read. */
  readonly times: number
  /** The document that it ran in. Two frames may have the same address. */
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
 * What the page ran, told by the debugger of the browser and by nothing that runs in the page. It tells
 * each script that it read, even if it left the document at once, and stops right before the engine
 * begins to evaluate one: also each module of a graph, and one without any code. It goes on at once. A
 * script that failed after that counts all the same. The measurement reads the page from a world of its
 * own, so none of its code is taken for code of the page. `changed` hears of each script that the page
 * reads or begins, and of each document.
 */
export const watchExecution = async (page: Page, changed: () => void = () => {}) => {
  const session = await page.context().newCDPSession(page)
  const { frameTree } = await session.send("Page.getFrameTree")
  const main = frameTree.frame.id
  /** The address of the document of each frame, and the world of its scripts. */
  const addresses = new Map<string, string>()
  const documents = new Map<string, number>()
  session.on("Page.frameNavigated", ({ frame }) => {
    addresses.set(frame.id, frame.url)
    changed()
  })
  await session.send("Page.enable")

  const scripts = new Map<
    string,
    {
      readonly owner: string
      readonly document: string
      readonly script: Omit<ExecutedScript, "frame" | "text" | "times">
      readonly text: Promise<string | undefined>
      times: number
    }
  >()
  /** The ones of other worlds, as the ones of the measurement. */
  const others = new Set<string>()
  let unclear = false
  session.on("Debugger.scriptParsed", (event) => {
    const world = event.executionContextAuxData as
      | { isDefault?: boolean; frameId?: string }
      | undefined
    if (world?.isDefault !== true || event.scriptLanguage === "WebAssembly") {
      others.add(event.scriptId)
      return
    }
    changed()
    const owner = world.frameId ?? ""
    scripts.set(event.scriptId, {
      owner,
      document: addresses.get(owner) ?? "about:blank",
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
      times: 0,
    })
  })
  session.on("Debugger.paused", ({ reason, data, callFrames }) => {
    // Before anything else, whatever the reason: a page may have a `debugger` too. It only fails when
    // the page is already closing, or else leaves it to the limit of the measurement.
    session.send("Debugger.resume").catch(() => (unclear = true))
    if (reason !== "instrumentation") {
      // More than one reason at once, which may hide the beginning of a script.
      if (reason === "ambiguous") unclear = true
      return
    }
    const id = data?.scriptId ?? callFrames[0]?.location.scriptId ?? ""
    const began = scripts.get(id)
    if (began) {
      began.times += 1
      changed()
    } else if (!others.has(id)) unclear = true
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
    const world = context.auxData as { isDefault?: boolean; frameId?: string } | undefined
    if (world?.isDefault !== true) return
    worlds.add(context.id)
    documents.set(world.frameId ?? "", context.id)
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
  session.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
    // Not even its headers came. The browser does not always say that one came from its disk, as when it
    // was asked for while the first one was still on its way.
    if (encodedDataLength === 0) kept.add(requestId)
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
  await session.send("Debugger.enable")
  await session.send("Debugger.setInstrumentationBreakpoint", {
    instrumentation: "beforeScriptExecution",
  })

  return {
    /** Runs in the page, serialized, so it must not reference anything outside its own body. */
    evaluate: async <T, A extends readonly unknown[]>(
      run: (...values: A) => T | Promise<T>,
      ...values: A
    ): Promise<T> => {
      const { executionContextId } = await session.send("Page.createIsolatedWorld", {
        frameId: main,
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
    /** Whether something of the page failed and nothing handled it, without what it said. */
    failed: (): boolean => errors.size > 0,
    /** Whether the debugger said something that this does not know how to count. */
    unclear: (): boolean => unclear,
    /** What there is now: what comes while the texts are read is not of this visit. */
    executed: (deadline: Deadline): Promise<ExecutedScript[]> =>
      Promise.all(
        [...scripts.values()].map(async ({ owner, document, script, text, times }) => ({
          ...script,
          // A document that the page left behind is not the page either.
          frame: owner === main && script.context === documents.get(main) ? null : document,
          times,
          text: await deadline.within(text),
        }))
      ),
  }
}
