import type { Page } from "@playwright/test"

import type { Deadline } from "./deadline.ts"

export interface ExecutedScript {
  /** The document or the file that it came from. Empty for one that another script made. */
  readonly address: string
  readonly module: boolean
  /** Nothing when the browser did not give it back. */
  readonly text: string | undefined
}

/**
 * What the page ran, told by the debugger of the browser: a script counts even if it left the document
 * at once, and one that never ran does not. The measurement reads the page from a world of its own, so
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

/**
 * The scripts that no other list has: neither files, which the network tells, nor the ones written in
 * the document, each of which accounts for one with its text.
 */
export const addedScripts = (
  executed: readonly ExecutedScript[],
  isFile: (address: string) => boolean,
  written: readonly string[]
): ExecutedScript[] => {
  const rest = [...written]
  return executed.filter(({ address, text }) => {
    if (isFile(address)) return false
    const index = text === undefined ? -1 : rest.indexOf(text)
    if (index >= 0) rest.splice(index, 1)
    return index < 0
  })
}
