import type { Page } from "@playwright/test"

import type { Deadline } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import type { Unmeasured } from "./samples.ts"
import { textOf, withoutHash } from "./script-origins.ts"
import type { ReceivedBody, WayOfScript } from "./watch-scripts.ts"
import { watchWorkers } from "./watch-workers.ts"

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
  readonly document: string
}

/** A request for a script, known by the browser from its first address to its end. */
export interface RequestedScript {
  /** The document that asked for it, and its frame as in `ExecutedScript`. */
  readonly document: string
  readonly frame: string | null
  /** Each address that it went to, with its fragment. */
  readonly way: readonly string[]
  /** Only asked for to have it ready, which does not say that anything ran it. */
  readonly ahead: boolean
  /** Whether the browser refused it or lost it. It then proves nothing. */
  readonly failed: boolean
  /** What came for it, or nothing when that is not known for certain. */
  readonly body: Buffer | undefined
  readonly text: string | undefined
}

/** How the browser says that it did not run a file because of its integrity, even one that it had. */
const INTEGRITY = "Failed to find a valid digest in the 'integrity' attribute"

const NOTHING = Promise.resolve(undefined)

/** Far above every budget. A body that does not fit is not given back, and refuses the sample. */
const BODIES_LIMIT = 64 * 1024 * 1024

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
  /** The document that each frame has, by an identifier that the browser never uses again. */
  const documents = new Map<string, { readonly loader: string; readonly address: string }>()
  const documentOf = (frame: string) =>
    documents.get(frame) ?? { loader: `none ${frame}`, address: "about:blank" }
  session.on("Page.frameNavigated", ({ frame }) => {
    documents.set(frame.id, {
      loader: frame.loaderId,
      address: frame.url + (frame.urlFragment ?? ""),
    })
    changed()
  })
  await session.send("Page.enable")

  interface Script {
    readonly owner: string
    readonly address: string
    readonly script: Omit<ExecutedScript, "frame" | "text" | "times">
    readonly text: Promise<string | undefined>
    times: number
  }
  const scripts: Script[] = []
  /**
   * By the identifier that the engine gives now, which another process may give again. The ones of other
   * worlds, as the ones of the measurement, have nothing.
   */
  const known = new Map<string, Script | undefined>()
  let unclear = false
  session.on("Debugger.scriptParsed", (event) => {
    const world = event.executionContextAuxData as
      | { isDefault?: boolean; frameId?: string }
      | undefined
    if (world?.isDefault !== true || event.scriptLanguage === "WebAssembly") {
      known.set(event.scriptId, undefined)
      return
    }
    changed()
    const owner = world.frameId ?? ""
    const { loader, address } = documentOf(owner)
    const script: Script = {
      owner,
      address,
      script: {
        // Not `url`, which a comment inside the script may change.
        address: event.embedderName ?? "",
        line: event.startLine,
        column: event.startColumn,
        module: event.isModule ?? false,
        document: loader,
      },
      text: session.send("Debugger.getScriptSource", { scriptId: event.scriptId }).then(
        ({ scriptSource }) => scriptSource,
        () => undefined
      ),
      times: 0,
    }
    scripts.push(script)
    known.set(event.scriptId, script)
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
    const began = known.get(id)
    if (began) {
      began.times += 1
      changed()
    } else if (!known.has(id)) unclear = true
  })
  const workers = await watchWorkers(page)
  let refused = false
  session.on("Log.entryAdded", ({ entry }) => {
    if (entry.source === "security" && entry.text.startsWith(INTEGRITY)) refused = true
  })
  await session.send("Log.enable")

  // Only the worlds of the page, and not an error that it handled after all. A page that goes to another
  // document may use the same identifiers again.
  const worlds = new Set<number>()
  const errors = new Set<number>()
  let before = false
  session.on("Runtime.executionContextsCleared", () => {
    before ||= errors.size > 0
    worlds.clear()
    errors.clear()
  })
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const world = context.auxData as { isDefault?: boolean } | undefined
    if (world?.isDefault === true) worlds.add(context.id)
    else worlds.delete(context.id)
  })
  session.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    const { exceptionId, executionContextId } = exceptionDetails
    if (executionContextId === undefined || worlds.has(executionContextId)) errors.add(exceptionId)
  })
  session.on("Runtime.exceptionRevoked", ({ exceptionId }) => errors.delete(exceptionId))
  await session.send("Runtime.enable")

  // Every request for a script, in the order of the page, with what arrived for it.
  interface Asked {
    readonly owner: string
    readonly document: string
    readonly address: string
    readonly way: string[]
    readonly ahead: boolean
    failed: boolean
    status: number
    type: string | undefined
  }
  const requests = new Map<string, Asked>()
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
  session.on("Network.requestWillBeSent", ({ requestId, request, type, loaderId, frameId }) => {
    if (type !== "Script") return
    const owner = frameId ?? ""
    // One that is sent to another address keeps its identifier.
    const asked = requests.get(requestId) ?? {
      ...{ owner, document: loaderId, address: documentOf(owner).address, way: [] },
      ...{ ahead: request.isLinkPreload === true, failed: false, status: 0, type: undefined },
    }
    asked.way.push(request.url + (request.urlFragment ?? ""))
    requests.set(requestId, asked)
  })
  session.on("Network.loadingFailed", ({ requestId }) => {
    const asked = requests.get(requestId)
    if (asked) asked.failed = true
  })
  session.on("Network.requestServedFromCache", ({ requestId }) => kept.add(requestId))
  session.on("Network.responseReceived", ({ requestId, response }) => {
    if (response.fromDiskCache || response.fromPrefetchCache) kept.add(requestId)
    const asked = requests.get(requestId)
    if (!asked) return
    asked.status = response.status
    asked.type = Object.entries(response.headers).find(
      ([name]) => name.toLowerCase() === "content-type"
    )?.[1]
  })
  session.on("Network.dataReceived", ({ requestId, dataLength }) => {
    sizes.set(requestId, (sizes.get(requestId) ?? 0) + dataLength)
  })
  session.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
    // Not even its headers came. The browser does not always say that one came from its disk, as when it
    // was asked for while the first one was still on its way.
    if (encodedDataLength === 0) kept.add(requestId)
    if (requests.has(requestId)) {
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
    workers: (): Promise<Unmeasured[]> => workers(),
    /** What arrived in full for one of the requests that went the same way, counted from 0. */
    received: async (
      { way, inPage }: WayOfScript,
      turn: number
    ): Promise<ReceivedBody | undefined> => {
      const same = [...requests].filter(
        ([, asked]) =>
          (asked.owner === main) === inPage &&
          asked.way.map(withoutHash).join("\n") === way.map(withoutHash).join("\n")
      )
      const id = same[turn]?.[0]
      const body = id === undefined ? undefined : await bodies.get(id)
      return id === undefined || !body ? undefined : { body, kept: kept.has(id) }
    },
    /** Whether something of the page failed and nothing handled it, without what it said. */
    failed: (): boolean => before || errors.size > 0,
    /** Whether the browser kept something from running, or from being used, for its integrity. */
    refused: (): boolean => refused,
    /** Whether the debugger said something that this does not know how to count. */
    unclear: (): boolean => unclear,
    /** The ones of now, each with its own end. */
    requested: (deadline: Deadline): Promise<RequestedScript[]> => {
      const page = documentOf(main).loader
      return Promise.all(
        [...requests].map(
          async ([id, { owner, document, address, way: path, ahead, failed, status, type }]) => {
            const way = [...path]
            const frame = owner === main && document === page ? null : address
            const answered = !failed && status >= 200 && status < 300
            // Another answer than a file, or than the one that says that it has not changed, runs nothing.
            const isLost = failed || (status >= 300 && status !== 304)
            const found = answered ? await deadline.within(bodies.get(id) ?? NOTHING) : undefined
            const text = found && textOf(type, found)
            return { document, frame, way, ahead, failed: isLost, body: found, text }
          }
        )
      )
    },
    /** What there is now: what comes while the texts are read is not of this visit. */
    executed: (deadline: Deadline): Promise<ExecutedScript[]> => {
      const page = documentOf(main).loader
      return Promise.all(
        scripts.map(async ({ owner, address, script, text, times }) => ({
          ...script,
          // A document that the page left behind is not the page either.
          frame: owner === main && script.document === page ? null : address,
          times,
          text: await deadline.within(text),
        }))
      )
    },
  }
}
