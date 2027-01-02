// What Vitest and Node say of a run with a report goes to the log and to the summary of the job, which are public.
// A failure quotes what a test read, and a name may be made of it, so a line with a text of the pages is left out
// (Spec 005, CA-48), with its file and place still said. Every other line goes on as it comes: a job that is
// stopped has its log until there, and nothing waits in memory. No package is needed: some jobs install none.
import { join } from "node:path"
import { type Readable, Transform, type Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { StringDecoder } from "node:string_decoder"
import { stripVTControlCharacters } from "node:util"

import { openText } from "../apps/web/src/content/consumed.ts"
import { readJson } from "../apps/web/src/content/json-text.ts"
import type { SiteContent } from "../apps/web/src/content/schema.ts"
import {
  commonTexts,
  contentTexts,
  MARKS,
  type OwnText,
  placesIn,
  readings,
  soughtOf,
} from "./page-texts.mts"

export const LEFT_OUT = "(a line with a text of the pages was left out)"
const TOO_LONG = "(a line that is too long was left out)"
const LONGEST_LINE = 1024 * 1024
// A message has parts of a text, as the ones between two marks. This many characters in a row are of it.
const PART = 20
// Before the sign of a cut value, fewer are enough.
const CUT_PART = 8

// Between the name of a group and the one of a test.
const NAMES = / [>›] /
// What a runner says after a name: how long it took, how many tests it has, how often it ran and why it did not.
const AFTER_NAME = /(?: (?:\(?[\d.]+ ?m?s\)?|\(\d+\)|\((?:retry|repeat) x\d+\)|# .*)){1,4}$/

// What is after the last sign of a value, as in `Error: a reason`, without what closes an error that is inside
// another one. It looks at each character once, because a line may be as long as the limit.
const valueOf = (said: string): string[] => {
  const at = said.lastIndexOf(": ")
  if (at < 0) return []
  const value = said.slice(at + 2)
  let end = value.length
  while (end > 0 && " ])}{,".includes(value.charAt(end - 1))) end -= 1
  return [value, value.slice(0, end)]
}

export const oneLine = (text: string): string =>
  text.normalize("NFC").replaceAll(/\s+/g, " ").trim()

const unique = (texts: readonly string[]): string[] => [...new Set(texts)]

/**
 * What a text is looked for as: itself and without the sequences of a terminal, which a runner takes out. One
 * that has nothing to see is not looked for, because every line with colors has those sequences.
 */
export const referencesOf = (text: string): string[] => {
  const plain = stripVTControlCharacters(text)
  if (!/[^\s\p{C}]/u.test(plain)) return []
  return unique([text, plain].flatMap((one) => [one, oneLine(one)]))
}

/** What may be read of something that was said, also when the sequences of a terminal are written with escapes. */
export const formsOf = (said: string): string[] =>
  unique(
    [said, ...readings(stripVTControlCharacters(said))]
      .flatMap((one) => [one, stripVTControlCharacters(one)])
      .map(oneLine)
  )

/** A line as it may be said. */
export type Close = (line: string) => string

const commonOf = (root: string): string => {
  try {
    return commonTexts(root).join("\n")
  } catch {
    // Without them, more is left out.
    return ""
  }
}

// Every text that a file has, or its bytes when it is not JSON: a log is needed the most when a file is wrong, so
// here nothing is refused.
const textsIn = (path: string): Pick<OwnText, "text" | "technology">[] => {
  const text = openText(path)
  if (text === undefined) return []
  const json = readJson(text)
  if ("problems" in json) return [{ text }]
  const content = json.value as SiteContent
  // The language of a file of the SEO is a name that many tests have, and not a text.
  return contentTexts({ source: "site", content }).filter(({ key }) => key !== "locale")
}

const readQuotes = (root: string): ((said: string) => boolean) => {
  const common = commonOf(root)
  const readFrom = (base: string) =>
    [
      ...["profile", "experience", "projects", "site"].map((name) => `content/${name}.json`),
      ...["en", "pt-BR"].map((name) => `seo/${name}.json`),
    ].flatMap((file) => textsIn(join(root, "apps/web", base, file)))
  const site = readFrom("")
  const test = readFrom("test")
  const siteLabels = new Set(site.filter(({ technology }) => technology).map(({ text }) => text))
  const shared = new Set(
    test
      .filter(({ technology, text }) => technology && siteLabels.has(text))
      .map(({ text }) => text)
  )
  const read = [...site, ...test]
    .filter(({ text, technology }) => !technology || !shared.has(text))
    .map(({ text }) => text)
  const texts = unique(read.flatMap(referencesOf))
  const { sought } = soughtOf(
    [...MARKS, ...texts.map((text) => ({ place: "a text", text }))],
    common === "" ? [] : [common]
  )
  // Each line of a text is alone in a difference.
  const whole = new Set(
    read
      .flatMap((text) => [text, ...text.split(/[\r\n]+/)].flatMap(referencesOf))
      .filter((text) => !common.includes(text))
  )
  const parts = new Set<string>()
  const starts = new Map<string, string[]>()
  for (const text of whole) {
    // The start of an address is of many others, and a part with sequences may have almost nothing else.
    if (/^(?:https?|mailto):\S*$/.test(text) || stripVTControlCharacters(text) !== text) continue
    for (let at = 0; at + PART <= text.length; at += 1) {
      const part = text.slice(at, at + PART)
      if (!common.includes(part)) parts.add(part)
    }
    const start = text.slice(0, CUT_PART)
    if (start.length === CUT_PART) starts.set(start, [...(starts.get(start) ?? []), text])
  }
  const hasPart = (said: string): boolean => {
    for (let at = 0; at + PART <= said.length; at += 1) {
      if (parts.has(said.slice(at, at + PART))) return true
    }
    return false
  }
  const isCut = (said: string): boolean =>
    said
      .split(/…|\.{3}/)
      .slice(0, -1)
      .some((piece) => {
        for (let at = piece.length - CUT_PART; at >= 0; at -= 1) {
          const own = starts.get(piece.slice(at, at + CUT_PART))
          const cut = piece.slice(at)
          if (own?.some((text) => text.startsWith(cut)) && !common.includes(cut)) return true
        }
        return false
      })
  // A single word may be anywhere by itself, but not as a whole value, side of a difference or name.
  const isWhole = (said: string): boolean =>
    valueOf(said).some((value) => whole.has(value)) ||
    [...said.matchAll(/(["'`])(.*?)\1/g)].some(([, , value = ""]) =>
      [value, ...value.split(NAMES)].some((one) => whole.has(one))
    ) ||
    said.split(NAMES).some((piece) => {
      const name = piece.replace(AFTER_NAME, "")
      // Before it there is a sign of the runner, and a text may have only signs too.
      const names = [name.replace(/^[^\p{L}\p{N}\s] /u, ""), name.replace(/^[^\p{L}\p{N}]+/u, "")]
      return [piece, name, ...names].some((one) => whole.has(one.trim()))
    })
  return (said) => {
    const plain = stripVTControlCharacters(said)
    if (placesIn(plain, sought).length > 0) return true
    return formsOf(said).some(
      (one) =>
        hasPart(one) ||
        isCut(one) ||
        isWhole(one) ||
        // Only once more for a line where an escape was a sequence.
        (one.length < plain.length && placesIn(one, sought).length > 0)
    )
  }
}

const SOURCE = /(?:apps|packages|infra|scripts)\/[\w./-]+\.m?tsx?(?::\d+){0,2}/
// An annotation of GitHub, which reads it also after spaces.
const COMMAND = /^\s*::(error|warning|notice)(?: (.*?))?::(.*)$/s
// The only parts of it that are said again: a file of the repository, and numbers.
const PLACES =
  /^(?:file=[^,:]*(?:apps|packages|infra|scripts)\/[\w./-]+\.m?tsx?|(?:line|endLine|col|column|endColumn)=\d+)$/
// How a part of it is written.
const ofCommand = (text: string): string =>
  text.replaceAll(/%(25|0D|0A|3A|2C)/gi, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16))
  )

/** What takes out of a line the texts that the pages of this checkout have. */
export const readClose = (root: string): Close => {
  const quotes = readQuotes(root)
  return (line) => {
    const [command, kind, properties = "", message = ""] =
      COMMAND.exec(stripVTControlCharacters(line)) ?? []
    if (command !== undefined) {
      // In the whole line, a name has the place after it, and a side of a difference has the other lines.
      const parts = [
        ...properties.split(",").map((one) => ofCommand(one.slice(one.indexOf("=") + 1))),
        ...ofCommand(message).split(/[\r\n]+/),
      ]
      if (![line, ...parts].some(quotes)) return line
      const places = properties.split(",").filter((one) => PLACES.test(one) && !quotes(one))
      return `::${kind}${places.length > 0 ? ` ${places.join(",")}` : ""}::${LEFT_OUT}`
    }
    if (!quotes(line)) return line
    const [file] = SOURCE.exec(line) ?? []
    return file === undefined || quotes(file) ? LEFT_OUT : `${LEFT_OUT} ${file}`
  }
}

/** A text of many lines, or nothing of it when a text of the pages is over them. */
export const closedText = (text: string, close: Close): string => {
  const said = text.split("\n").map(close).join("\n")
  const whole = said.replaceAll(LEFT_OUT, "").replaceAll(/\s+/g, " ")
  return close(whole) === whole ? said : LEFT_OUT
}

const closing = (close: Close): Transform => {
  const decoder = new StringDecoder("utf8")
  let rest = ""
  let isLong = false
  const lineOf = (end: string): string => {
    const line = isLong ? TOO_LONG : close(rest + end)
    rest = ""
    isLong = false
    return line
  }
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const pieces = decoder.write(chunk).split("\n")
      const last = pieces.pop() ?? ""
      const lines = pieces.map((piece) => `${lineOf(piece)}\n`).join("")
      if (!isLong) rest += last
      if (rest.length > LONGEST_LINE) {
        rest = ""
        isLong = true
      }
      done(null, lines)
    },
    flush(done) {
      const end = decoder.end()
      done(null, isLong || rest + end !== "" ? lineOf(end) : "")
    },
  })
}

type Child = {
  stdout: Readable | null
  stderr: Readable | null
  once: (event: "exit", listener: () => void) => unknown
}

/**
 * Says what a process says, line by line, until its end. Another one that it started and left behind may still
 * have its streams open, and is only waited for a little.
 */
export const closeOutput = async (
  child: Child,
  close: Close,
  to: { stdout: Writable; stderr: Writable } = process,
  grace = 5_000
): Promise<void> => {
  let isLate = false
  let timer: NodeJS.Timeout | undefined
  child.once("exit", () => {
    timer = setTimeout(() => {
      isLate = true
      child.stdout?.destroy()
      child.stderr?.destroy()
    }, grace)
  })
  const say = async (from: Readable | null, own: Writable): Promise<void> => {
    if (!from) return
    try {
      await pipeline(from, closing(close), own, { end: false })
    } catch (error) {
      if (!isLate) throw error
    }
  }
  try {
    await Promise.all([say(child.stdout, to.stdout), say(child.stderr, to.stderr)])
  } finally {
    clearTimeout(timer)
  }
}
