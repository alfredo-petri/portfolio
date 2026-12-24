// A closed JSON parser for the public RUM endpoint. It rejects duplicate keys, __proto__, unpaired
// surrogates, non-finite numbers, invalid escapes, trailing data and deep nesting, which
// JSON.parse accepts or leaves for later code.
export class StrictJsonError extends Error {
  constructor() {
    super("invalid json")
  }
}

const MAX_DEPTH = 32
function fail(): never {
  throw new StrictJsonError()
}

const decodeUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export const decodeStrictUtf8 = (bytes: Buffer): string => {
  let decoded: string
  try {
    decoded = decodeUtf8.decode(bytes)
  } catch {
    throw new StrictJsonError()
  }
  return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded
}

const hasUnpairedSurrogate = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const isWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

const HEX = /^[0-9a-fA-F]{4}$/

export const parseStrictJson = (text: string): unknown => {
  let index = 0

  const peek = (): number => text.charCodeAt(index)
  const skipWhitespace = (): void => {
    while (index < text.length && isWhitespace(peek())) index++
  }
  const expect = (literal: string): void => {
    if (!text.startsWith(literal, index)) fail()
    index += literal.length
  }
  const parseHex4 = (): number => {
    const hex = text.slice(index, index + 4)
    if (!HEX.test(hex)) fail()
    index += 4
    return Number.parseInt(hex, 16)
  }
  const parseString = (): string => {
    if (peek() !== 0x22) fail()
    index++
    let result = ""
    for (;;) {
      if (index >= text.length) fail()
      const code = peek()
      if (code === 0x22) {
        index++
        break
      }
      if (code < 0x20) fail()
      if (code === 0x5c) {
        index++
        if (index >= text.length) fail()
        const escaped = text[index]!
        index++
        if (escaped === '"' || escaped === "\\" || escaped === "/") result += escaped
        else if (escaped === "b") result += "\b"
        else if (escaped === "f") result += "\f"
        else if (escaped === "n") result += "\n"
        else if (escaped === "r") result += "\r"
        else if (escaped === "t") result += "\t"
        else if (escaped === "u") {
          const unit = parseHex4()
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (text[index] !== "\\" || text[index + 1] !== "u") fail()
            index += 2
            const low = parseHex4()
            if (!(low >= 0xdc00 && low <= 0xdfff)) fail()
            result += String.fromCharCode(unit, low)
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            fail()
          } else {
            result += String.fromCharCode(unit)
          }
        } else fail()
        continue
      }
      const unit = text.charCodeAt(index)
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(index + 1)
        if (!(next >= 0xdc00 && next <= 0xdfff)) fail()
        result += text.slice(index, index + 2)
        index += 2
        continue
      }
      if (unit >= 0xdc00 && unit <= 0xdfff) fail()
      result += text[index]!
      index++
    }
    if (hasUnpairedSurrogate(result)) fail()
    return result
  }
  const parseNumber = (): number => {
    const start = index
    if (peek() === 0x2d) index++
    if (peek() === 0x30) {
      index++
      const next = peek()
      if (next >= 0x30 && next <= 0x39) fail()
    } else if (peek() >= 0x31 && peek() <= 0x39) {
      index++
      while (peek() >= 0x30 && peek() <= 0x39) index++
    } else fail()
    if (peek() === 0x2e) {
      index++
      if (!(peek() >= 0x30 && peek() <= 0x39)) fail()
      while (peek() >= 0x30 && peek() <= 0x39) index++
    }
    if (peek() === 0x65 || peek() === 0x45) {
      index++
      if (peek() === 0x2b || peek() === 0x2d) index++
      if (!(peek() >= 0x30 && peek() <= 0x39)) fail()
      while (peek() >= 0x30 && peek() <= 0x39) index++
    }
    const value = Number(text.slice(start, index))
    if (!Number.isFinite(value)) fail()
    return value
  }
  const parseArray = (depth: number): unknown[] => {
    expect("[")
    skipWhitespace()
    const result: unknown[] = []
    if (peek() === 0x5d) {
      index++
      return result
    }
    for (;;) {
      result.push(parseValue(depth + 1))
      skipWhitespace()
      if (peek() === 0x2c) {
        index++
        skipWhitespace()
        continue
      }
      if (peek() === 0x5d) {
        index++
        return result
      }
      fail()
    }
  }
  const parseObject = (depth: number): Record<string, unknown> => {
    expect("{")
    skipWhitespace()
    const result = Object.create(null) as Record<string, unknown>
    const keys = new Set<string>()
    if (peek() === 0x7d) {
      index++
      return result
    }
    for (;;) {
      if (peek() !== 0x22) fail()
      const key = parseString()
      if (key === "__proto__" || keys.has(key)) fail()
      keys.add(key)
      skipWhitespace()
      expect(":")
      result[key] = parseValue(depth + 1)
      skipWhitespace()
      if (peek() === 0x2c) {
        index++
        skipWhitespace()
        continue
      }
      if (peek() === 0x7d) {
        index++
        return result
      }
      fail()
    }
  }
  const parseValue = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail()
    skipWhitespace()
    if (index >= text.length) fail()
    const code = peek()
    if (code === 0x7b) return parseObject(depth)
    if (code === 0x5b) return parseArray(depth)
    if (code === 0x22) return parseString()
    if (code === 0x74) {
      expect("true")
      return true
    }
    if (code === 0x66) {
      expect("false")
      return false
    }
    if (code === 0x6e) {
      expect("null")
      return null
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) return parseNumber()
    fail()
  }

  const value = parseValue(0)
  skipWhitespace()
  if (index !== text.length) fail()
  return value
}
