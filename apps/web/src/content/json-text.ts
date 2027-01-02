import { repeatedKeyPositions } from "./repeated-keys.ts"

// Reads JSON that somebody wrote by hand and says where it is wrong, without a word of it: the parser
// would quote it. It imports no package, so that the plan of the measurements can use it as well.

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

/** The value of a text, or each place where it is wrong. A key repeated in its object is wrong. */
export const readJson = (
  text: string
): { readonly value: unknown } | { readonly problems: readonly string[] } => {
  const problemsAt = (problem: string, positions: readonly number[]) => ({
    problems: describePositions(text, positions).map((place) => `${problem} at ${place}`),
  })
  const result = tryParse(text)
  if ("failure" in result) {
    return problemsAt("is not valid JSON", [failurePosition(text, result.failure)])
  }
  const repeated = repeatedKeyPositions(text)
  return repeated.length === 0 ? result : problemsAt("has a repeated key", repeated)
}
