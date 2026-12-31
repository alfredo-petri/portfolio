import { repeatedKeyPositions } from "./repeated-keys.ts"
import { invalidContent, parseContent, type SiteContent } from "./schema.ts"

type ContentFile = keyof SiteContent
type Parsed = { readonly value: unknown } | { readonly failure: string }

const tryParse = (text: string): Parsed => {
  try {
    return { value: JSON.parse(text) as unknown }
  } catch (error) {
    return { failure: error instanceof Error ? error.message : "" }
  }
}

const isUnexpectedToken = (text: string): boolean => {
  const result = tryParse(text)
  return "failure" in result && result.failure.startsWith("Unexpected token")
}

/**
 * V8 gives a position in every message except two: the end of the text and an unexpected token,
 * which it quotes. That token is the last character of the shortest beginning refused because of it.
 */
const failurePosition = (text: string, failure: string): number => {
  const position = / at position (\d+) \(line \d+ column \d+\)$/.exec(failure)?.[1]
  if (position !== undefined) return Number(position)
  if (!isUnexpectedToken(text)) return text.length
  let accepted = 0
  let refused = text.length
  while (refused - accepted > 1) {
    const middle = Math.floor((accepted + refused) / 2)
    if (isUnexpectedToken(text.slice(0, middle))) refused = middle
    else accepted = middle
  }
  return accepted
}

/** Describes increasing positions in a single pass, however many they are. */
const describePositions = (text: string, positions: readonly number[]): string[] => {
  const lineBreaks = text.matchAll(/\r\n|\r|\n/g)
  let lineBreak = lineBreaks.next().value
  let line = 1
  let lineStart = 0
  return positions.map((position) => {
    while (lineBreak && lineBreak.index < position) {
      line++
      lineStart = lineBreak.index + lineBreak[0].length
      lineBreak = lineBreaks.next().value
    }
    return `line ${line}, column ${position - lineStart + 1}`
  })
}

/** The files arrive as text because a JSON import, like `JSON.parse`, may print what it refuses. */
export const readContent = (
  texts: Readonly<Record<ContentFile, string>>,
  now: Date
): SiteContent => {
  const problems: string[] = []
  const report = (file: ContentFile, problem: string, positions: readonly number[]): void => {
    for (const place of describePositions(texts[file], positions)) {
      problems.push(`${file}.json: ${problem} at ${place}`)
    }
  }
  const read = (file: ContentFile): unknown => {
    const result = tryParse(texts[file])
    if ("value" in result) {
      report(file, "has a repeated key", repeatedKeyPositions(texts[file]))
      return result.value
    }
    report(file, "is not valid JSON", [failurePosition(texts[file], result.failure)])
    return undefined
  }
  const files = {
    profile: read("profile"),
    experience: read("experience"),
    projects: read("projects"),
    site: read("site"),
  }
  if (problems.length > 0) throw invalidContent(problems)
  return parseContent(files, now)
}
