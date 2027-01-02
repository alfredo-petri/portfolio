const characterOf = (code: number): string =>
  code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD"
/** What HTML reads in a number from 0x80 to 0x9F, which is a sign of windows-1252. Five of them have none there. */
const FROM_0X80 =
  "\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F" +
  "\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178"
const referenceOf = (code: number): string => {
  if (code >= 0xd800 && code <= 0xdfff) return "\uFFFD"
  return FROM_0X80[code - 0x80] ?? characterOf(code)
}
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
/** The other signs that can write an address. Unlike the ones above, each name has a single case. */
const SIGN_NAMES: Readonly<Record<string, string>> = {
  ...{ colon: ":", semi: ";", comma: ",", sol: "/", num: "#", percnt: "%", equals: "=" },
  ...{ plus: "+", period: ".", quest: "?", lpar: "(", rpar: ")", Tab: "\t", NewLine: "\n" },
}
const SINGLE: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
}

export const SCRIPT_LINE_TERMINATOR = /\r\n|[\n\r\u2028\u2029]/.source
const ESCAPES = {
  script: String.raw`\\u\{(?<point>[\da-f]{1,6})\}|\\u(?<unit>[\da-f]{4})|\\x(?<byte>[\da-f]{2})|\\(?:(?<continuation>${SCRIPT_LINE_TERMINATOR})|(?<one>[^ux]))`,
  html: String.raw`&#(?<decimal>\d+);?|&#x(?<hexadecimal>[\da-f]+);?|&(?<name>${[
    ...Object.keys(NAMED),
    ...Object.keys(SIGN_NAMES),
  ].join("|")});`,
  address: String.raw`(?<bytes>(?:%[\da-f]{2})+)`,
}
const SIGNS = { script: "\\", html: "&", address: "%" }
type Language = keyof typeof ESCAPES

type Decoder = (
  text: string,
  onEscape?: (start: number, length: number, decoded: string) => void
) => string

// Undo the escapes of each language once, all in the same pass.
const decoderOf = (...languages: readonly Language[]): Decoder => {
  const pattern = new RegExp(languages.map((one) => ESCAPES[one]).join("|"), "gi")
  const decoded = (whole: string, groups: Partial<Record<string, string>>): string => {
    const { point, unit, byte, continuation, one, decimal, hexadecimal, name, bytes } = groups
    if (point) return characterOf(Number.parseInt(point, 16))
    // Two units may be a single character once they are together.
    if (unit) return String.fromCharCode(Number.parseInt(unit, 16))
    if (byte) return String.fromCharCode(Number.parseInt(byte, 16))
    if (continuation) return ""
    if (one) return SINGLE[one] ?? one
    if (decimal) return referenceOf(Number(decimal))
    if (hexadecimal) return referenceOf(Number.parseInt(hexadecimal, 16))
    if (name) return NAMED[name.toLowerCase()] ?? SIGN_NAMES[name] ?? whole
    return bytes ? Buffer.from(bytes.replaceAll("%", ""), "hex").toString("utf8") : whole
  }
  return (text, onEscape) => {
    if (!languages.some((one) => text.includes(SIGNS[one]))) return text
    return text.replaceAll(pattern, (whole: string, ...found: unknown[]) => {
      const result = decoded(whole, found.at(-1) as Partial<Record<string, string>>)
      onEscape?.(found.at(-3) as number, whole.length, result)
      return result
    })
  }
}
export const unescaped = decoderOf("script", "html", "address")
const [ofScript, ofHtml, ofAddress] = [decoderOf("script"), decoderOf("html"), decoderOf("address")]
export const unescapedMarkup = decoderOf("script", "html")
export const [unescapedScript, unescapedHtml, unescapedAddress] = [ofScript, ofHtml, ofAddress]
/** Where ascending places of a text without its escapes are in the one that wrote it, in a single pass. */
export const writtenOffsets = (
  text: string,
  places: readonly number[],
  decode: Decoder
): number[] => {
  const offsets: number[] = []
  let moved = 0
  const locateUntil = (limit: number) => {
    let place = places[offsets.length]
    while (place !== undefined && place <= limit) {
      offsets.push(place + moved)
      place = places[offsets.length]
    }
  }
  decode(text, (start, length, decoded) => {
    locateUntil(start - moved)
    moved += length - decoded.length
  })
  locateUntil(Number.POSITIVE_INFINITY)
  return offsets
}
const STYLE_ESCAPE = /\\(?:([\da-f]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([^]))/.source
const NEXT_STYLE_ESCAPE = new RegExp(STYLE_ESCAPE, "iy")
/** Where an escape of CSS that starts here ends, with the space that may close its number. */
export const styleEscapeEnd = (text: string, at: number): number => {
  NEXT_STYLE_ESCAPE.lastIndex = at
  return NEXT_STYLE_ESCAPE.test(text) ? NEXT_STYLE_ESCAPE.lastIndex : at + 1
}
const ofStyle = (text: string): string =>
  text.replaceAll(
    new RegExp(STYLE_ESCAPE, "gi"),
    (_, code?: string, line?: string, one?: string) =>
      code ? characterOf(Number.parseInt(code, 16)) : line ? "" : (one ?? "")
  )
export const unescapedStyle = ofStyle

// Keep interpretations separate: undoing an unrelated language can hide a legitimate literal.
const NESTED: readonly (readonly ((text: string) => string)[])[] = [
  [ofHtml, ofScript],
  [ofHtml, ofStyle],
  [ofScript, ofHtml],
  [ofScript, ofScript],
  [ofScript, ofStyle],
  [ofAddress],
]
const DEPTH = 4
export const readings = (text: string): string[] => {
  if (!/[\\&%+]/.test(text)) return [text]
  const found = new Set([text])
  let last = text
  for (let depth = 1; depth < DEPTH; depth += 1) {
    const next = unescaped(last)
    if (next === last) break
    found.add(next)
    last = next
  }
  for (const one of [...found]) if (one.includes("\\")) found.add(ofStyle(one))
  for (const languages of NESTED) {
    let inside = text
    for (const undo of languages) {
      inside = undo(inside)
      found.add(inside)
    }
  }
  if (text.includes("+")) found.add(unescaped(text.replaceAll("+", " ")))
  return [...found]
}
