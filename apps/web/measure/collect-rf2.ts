import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import type { Browser } from "@playwright/test"

import { deadlineIn, untilAborted } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"
import { readPageState } from "./page-state.ts"
import type { Theme } from "./plan.ts"
import { activityOf, untilReady } from "./ready.ts"
import type {
  AddedScript,
  AskedFile,
  DocumentScripts,
  ExternalScript,
  FileRun,
  InlineScript,
  Rf2Capture,
  ScriptAddress,
  ScriptBytes,
  Unmeasured,
} from "./samples.ts"
import { addressOf, inertType, labelOf, NO_ADDRESS } from "./script-names.ts"
import {
  type DocumentRuns,
  type FileOrigin,
  isFile,
  offsetOf,
  originsOf,
  parsedText,
  runsIn,
  runsOf,
  surelyHad,
  unprovenOf,
} from "./script-origins.ts"
import { runsAs, type ScriptTag, staticImportsOf, waitsForever } from "./scripts.ts"
import { watchExecution } from "./watch-execution.ts"
import { missingOf, watchScripts } from "./watch-scripts.ts"

const START_TIMEOUT_MS = 30_000

const digestOf = (value: Buffer | string): string =>
  createHash("sha256").update(value).digest("hex")
const measured = (body: Buffer): ScriptBytes => ({
  bytes: body.byteLength,
  gzip: gzipSync(body).byteLength,
  sha256: digestOf(body),
})

/** The order of the network and of the frames is not a difference. */
const sorted = <T>(values: readonly T[]): T[] =>
  values
    .map((value) => [JSON.stringify(value), value] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, value]) => value)

interface Declared {
  /** The scripts inside the document, by their place among all of them. */
  readonly inline: readonly (ScriptTag & { readonly position: number; readonly text: string })[]
  readonly tags: readonly (ScriptTag & {
    readonly position: number
    readonly url: string
    /** The old `for` and `event`. */
    readonly waits: readonly [target: string | null, event: string | null]
  })[]
  /** What the islands and the preloads name. */
  readonly modules: readonly string[]
  /** Where the relative addresses of the document start. */
  readonly base: string
}

/** What the received document asks for. Runs in the page, so it uses nothing outside its body. */
function declaredScriptsOf(html: string): Declared {
  const parsed = new DOMParser().parseFromString(html, "text/html")
  // One that is not valid stays as it is written, and is found nowhere.
  const addressOf = (value: string) =>
    URL.canParse(value, parsed.baseURI) ? new URL(value, parsed.baseURI).href : value
  const inline: (ScriptTag & { position: number; text: string })[] = []
  const tags: (ScriptTag & {
    position: number
    url: string
    waits: [string | null, string | null]
  })[] = []
  // The browser that runs scripts does not read what is in a noscript.
  const scripts = [...parsed.querySelectorAll("script")].filter(
    (script) => script.closest("noscript") === null
  )
  scripts.forEach((script, position) => {
    const tag = {
      type: script.getAttribute("type"),
      language: script.getAttribute("language"),
      nomodule: script.hasAttribute("nomodule"),
    }
    const source = script.getAttribute("src")
    if (source === null) inline.push({ ...tag, position, text: script.textContent })
    else {
      const waits: [string | null, string | null] = [
        script.getAttribute("for"),
        script.getAttribute("event"),
      ]
      tags.push({ ...tag, position, url: addressOf(source), waits })
    }
  })
  const attributes = [
    ["astro-island", "component-url"],
    ["astro-island", "renderer-url"],
    ["astro-island", "before-hydration-url"],
    ['link[rel="modulepreload"]', "href"],
  ] as const
  const modules = attributes.flatMap(([selector, name]) =>
    [...parsed.querySelectorAll(selector)].flatMap((element) => {
      const value = element.getAttribute(name)
      return value ? [addressOf(value)] : []
    })
  )
  return { inline, tags, modules, base: parsed.baseURI }
}

/**
 * Which script of the document starts at each place, by its position among all of them, or -1. The
 * browser reads the document only up to there: the last script is then the open one. Runs in the page.
 */
function scriptsAt(html: string, offsets: readonly number[]): number[] {
  return offsets.map((offset) => {
    const parsed = new DOMParser().parseFromString(html.slice(0, offset), "text/html")
    const scripts = [...parsed.querySelectorAll("script")].filter(
      (script) => script.closest("noscript") === null
    )
    return scripts.at(-1)?.textContent === "" ? scripts.length - 1 : -1
  })
}

/** Whether the planned islands started, once they did or at the limit. Runs in the page. */
function islandsStarted(names: readonly string[], limit: number): Promise<boolean> {
  const end = performance.now() + limit
  return new Promise((resolve) => {
    const check = () => {
      const found = [...document.querySelectorAll("astro-island")]
      const started =
        found.length === names.length && found.every((island) => !island.hasAttribute("ssr"))
      if (started || performance.now() > end) resolve(started)
      else requestAnimationFrame(check)
    }
    check()
  })
}

/** One more frame and task, in which a component that has just started asks for more. */
function nextFrame(): Promise<boolean> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(true))))
}

/**
 * Loads the page once in a new context and keeps the bodies that the browser received since before
 * the navigation. It ends when the page is ready (ready.ts), and then takes what there is at that moment.
 * What ran without a file or a place in the document is in `added`, also when it was already gone by
 * then. A page that is not ready at the limit is refused, and the sample still says what it had and what
 * is missing: also a script that nobody declared and that the page asked for in vain. Nothing is asked
 * for again.
 */
export const collectRf2 = async (
  browser: Browser,
  id: string,
  requestedUrl: string,
  theme: Theme,
  islands: readonly string[],
  timeout = START_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<Rf2Capture> => {
  const deadline = deadlineIn(timeout)
  // The last tenth is left to read what there is, so that a page that is not ready can be described.
  const ready = deadlineIn(timeout * 0.9)
  const context = await browser.newContext({ colorScheme: theme, ignoreHTTPSErrors: true })
  const load = async (): Promise<Rf2Capture> => {
    const page = await context.newPage()
    const activity = activityOf()
    const scripts = watchScripts(
      context,
      // The one of a service worker has no frame.
      (request) => !request.serviceWorker() && request.frame() === page.mainFrame(),
      activity.changed
    )
    const execution = await watchExecution(page, activity.changed)
    // A page that never loads is still described, so its load is one of the things that make it ready.
    const response = await page.goto(requestedUrl, {
      waitUntil: "commit",
      timeout: deadline.left(),
    })
    const text = response && (await deadline.within(response.text()))
    const html = text && parsedText(text)
    const declared = html && (await deadline.within(execution.evaluate(declaredScriptsOf, html)))
    if (!declared) throw new MeasurementError("the page had no response in time")
    const tags = declared.tags.flatMap(({ url, position, waits, ...tag }) => {
      const kind = runsAs(tag)
      const module = kind === "module"
      const never = !module && waitsForever(...waits)
      return kind === null ? [] : [{ position, address: url, module, never }]
    })
    const modules = [
      ...declared.modules,
      ...declared.inline.flatMap(({ text: source, ...tag }) =>
        runsAs(tag) === "module" ? staticImportsOf(source, declared.base) : []
      ),
    ]

    const isReady = await untilReady({
      deadline: ready,
      activity,
      loaded: () => page.waitForLoadState("load", { timeout: ready.left() }),
      started: () => execution.evaluate(islandsStarted, islands, ready.left()),
      settled: () => scripts.settled(ready),
      nextFrame: () => execution.evaluate(nextFrame),
    })

    // All of it at once: what the page does from now on is not part of its start.
    const failed = execution.failed()
    const refused = execution.refused()
    const [requested, { received, unfinished, doubtful }, entered] = await Promise.all([
      execution.requested(deadline),
      scripts.collected(deadline, execution.received),
      execution.executed(deadline),
    ])
    // A page that cannot be read any more has no state, which the judge refuses.
    const state =
      (await deadline.within(execution.evaluate(readPageState)).catch(() => undefined)) ?? null
    const { origin } = new URL(requestedUrl)
    const workers = (await deadline.within(execution.workers())) ?? (["process"] as const)
    const offsets = entered.map(({ frame, address, line, column }) =>
      frame === null && isFile(address) && !scripts.has(address)
        ? (offsetOf(html, line, column) ?? 0)
        : 0
    )
    const places =
      (await deadline
        .within(execution.evaluate(scriptsAt, html, offsets))
        .catch(() => undefined)) ?? []
    const written = declared.inline.filter((tag) => runsAs(tag) !== null)
    const had = surelyHad(entered, requested, tags)
    const executed = entered.map((script, index) => ({
      ...script,
      place: places[index],
      had: had[index],
    }))
    const {
      files,
      page: main,
      frames,
      untraced,
      idle,
      runsAt,
    } = originsOf({
      ...{ executed, requested, received, asked: scripts.has, written },
      declared: tags,
    })
    const missing = [
      ...missingOf(tags, modules, [
        ...files
          .filter((file) => file.inPage || main.files.has(file))
          .map((file) => ({
            addresses: file.addresses,
            url: file.addresses.at(-1) ?? "",
            // Only a module has imports of its own.
            text: file.moduleText,
            runs: runsIn(main, file),
          })),
        ...main.added.map(({ address, module, text: source }) => ({
          addresses: [address],
          url: address,
          text: source,
          runs: runsOf(module, 1),
        })),
      ]),
      ...unprovenOf(tags, executed, requested),
      ...tags.filter(({ never }) => never).map(({ address }) => address),
      // Without a file, only the browser tells that it refused one.
      ...requested.flatMap(({ way: [address = ""], failed }) =>
        failed && !isFile(address) ? [address] : []
      ),
    ]
    const told = (address: string): ScriptAddress => addressOf(origin, address)
    const fileOf = ({ addresses }: FileOrigin) => ({
      address: told(addresses.at(-1) ?? ""),
      from: addresses.slice(0, -1).map(told),
    })
    const refOf = (file: FileOrigin) => ({
      ...{ ...fileOf(file), sha256: digestOf(file.body), textSha256: digestOf(file.text) },
    })
    /** Each way once, with how many times the document went by it. */
    const askedOf = (asked: DocumentRuns["asked"]): AskedFile[] => {
      const ways = new Map<string, AskedFile>()
      for (const { way, ahead, file } of asked) {
        const one = { way: way.map(told), file: refOf(file) }
        const key = JSON.stringify(one)
        const known = ways.get(key) ?? { times: 0, ahead: 0 }
        ways.set(key, {
          ...one,
          times: known.times + (ahead ? 0 : 1),
          ahead: known.ahead + (ahead ? 1 : 0),
        })
      }
      return sorted([...ways.values()])
    }
    const documentOf = ({ frame, files: ran, asked, added }: DocumentRuns): DocumentScripts => ({
      frame: frame === null ? null : told(frame),
      files: sorted(
        [...ran].flatMap(([file, runs]) =>
          [...runs.values()].map(
            ({ address, text: source, classic, module }): FileRun => ({
              address: told(address),
              file: refOf(file),
              textSha256: digestOf(source),
              classic,
              module,
            })
          )
        )
      ),
      asked: askedOf(asked),
      added: sorted(
        added.map(
          ({ module, address, text: source }): AddedScript => ({
            type: module ? "module" : "classic",
            address: address === "" ? NO_ADDRESS : told(address),
            ...measured(Buffer.from(source)),
          })
        )
      ),
    })
    const inlineOf = ({
      position,
      text: source,
      ...tag
    }: Declared["inline"][number]): InlineScript => ({
      position,
      type: runsAs(tag) ?? inertType(tag.type),
      runs: runsAt(position),
      ...measured(Buffer.from(source)),
    })
    return {
      id,
      requestedUrl,
      external: sorted(
        files.map(
          (file): ExternalScript => ({
            ...refOf(file),
            moduleTextSha256: digestOf(file.moduleText),
            received: file.received,
            ...measured(file.body),
          })
        )
      ),
      inline: written.map(inlineOf),
      declared: tags.map(({ position, address, module }) => ({
        position,
        type: module ? "module" : "classic",
        address: told(address),
      })),
      documents: [documentOf(main), ...sorted(frames.map(documentOf))],
      inert: declared.inline.filter((tag) => runsAs(tag) === null).map(inlineOf),
      missing: sorted(
        // Two that are told alike, as the ones of two blobs, are told once.
        [
          ...new Map(
            [...missing, ...unfinished].map(told).map((address) => [labelOf(address), address])
          ).values(),
        ]
      ),
      unmeasured: [
        ...workers,
        ...(untraced + doubtful > 0 || execution.unclear() ? (["untraced"] as const) : []),
        ...(idle > 0 ? (["idle"] as const) : []),
        ...(failed ? (["error"] as const) : []),
        ...(isReady ? [] : (["unready"] as const)),
        ...(refused ? (["integrity"] as const) : []),
      ] satisfies Unmeasured[],
      page: state,
    }
  }
  try {
    return await untilAborted(signal, load())
  } finally {
    ready.stop()
    deadline.stop()
    await context.close()
  }
}
