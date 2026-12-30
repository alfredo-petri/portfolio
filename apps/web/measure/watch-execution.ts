import type { Page } from "@playwright/test"

import type { Deadline } from "./deadline.ts"

export interface ExecutedScript {
  /** The file or the document that it came from. Empty for one that another script made. */
  readonly address: string
  readonly module: boolean
  /** Nothing when the browser did not give it back. */
  readonly text: string | undefined
}

/** What runs apart from the page, where its debugger does not see. */
const WORKERS: Readonly<Record<string, string>> = {
  worker: "worker",
  shared_worker: "shared worker",
  service_worker: "service worker",
}

/**
 * What the page ran, told by the debugger of the browser: a script counts even if it left the document
 * at once, one that ran twice counts twice, and one that never ran does not. The measurement reads the page from a world of its own, so
 * none of its code is taken for code of the page.
 */
export const watchExecution = async (page: Page) => {
  const session = await page.context().newCDPSession(page)
  const scripts: { address: string; module: boolean; text: Promise<string | undefined> }[] = []
  session.on("Debugger.scriptParsed", (event) => {
    const world = event.executionContextAuxData as { isDefault?: boolean } | undefined
    if (world?.isDefault !== true || event.scriptLanguage === "WebAssembly") return
    scripts.push({
      // Not `url`, which a comment inside the script may change.
      address: event.embedderName ?? "",
      module: event.isModule ?? false,
      text: session.send("Debugger.getScriptSource", { scriptId: event.scriptId }).then(
        ({ scriptSource }) => scriptSource,
        () => undefined
      ),
    })
  })
  // Any kind of worker, even one that has already ended: the browser tells of the shared ones too.
  const workers = new Set<string>()
  const browser = await page.context().browser()?.newBrowserCDPSession()
  if (!browser) throw new Error("the workers of the page cannot be seen")
  page.context().once("close", () => void browser.detach().catch(() => undefined))
  const { targetInfo: own } = await session.send("Target.getTargetInfo")
  browser.on("Target.targetCreated", ({ targetInfo }) => {
    const kind = WORKERS[targetInfo.type]
    if (kind && targetInfo.browserContextId === own.browserContextId) workers.add(kind)
  })
  await browser.send("Target.setDiscoverTargets", { discover: true })

  await session.send("Network.enable")
  // Requests answered by one would not be seen. Playwright blocks them with a script in the page.
  await session.send("Network.setBypassServiceWorker", { bypass: true })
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
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      }
      return result.value as T
    },
    workers: async (): Promise<string[]> => {
      // Every one that was created before this question comes before its answer.
      await browser.send("Target.getTargets")
      return [...workers].sort()
    },
    executed: (deadline: Deadline): Promise<ExecutedScript[]> =>
      Promise.all(
        scripts.map(async ({ address, module, text }) => ({
          address,
          module,
          text: await deadline.within(text),
        }))
      ),
  }
}

const withoutHash = (address: string): string => address.replace(/#.*$/, "")

/**
 * Gives each execution to what it came from, by the address that the browser keeps for it: a file, or
 * a script written in a document. One that another script made has none, so it is always an added one,
 * even if its text is the one of a script that is written and that did not run.
 */
export const executionsOf = (
  executed: readonly ExecutedScript[],
  isFile: (address: string) => boolean,
  written: readonly string[]
) => {
  const files = new Map<string, number>()
  const runs = written.map(() => 0)
  const added: ExecutedScript[] = []
  for (const script of executed) {
    const address = withoutHash(script.address)
    if (isFile(address)) {
      files.set(address, (files.get(address) ?? 0) + 1)
      continue
    }
    // The document may change its address, and a frame has scripts that are not in it.
    const index = /^https?:/i.test(address)
      ? written.findIndex((text, at) => runs[at] === 0 && text === script.text)
      : -1
    if (index < 0) added.push(script)
    else runs[index] = 1
  }
  return {
    added,
    /** For each written script, in its order: 0 or 1. */
    written: runs,
    /** Of a file, by every address that led to it. */
    ofFile: (addresses: readonly string[]): number =>
      [...new Set(addresses.map(withoutHash))].reduce(
        (total, address) => total + (files.get(address) ?? 0),
        0
      ),
  }
}
