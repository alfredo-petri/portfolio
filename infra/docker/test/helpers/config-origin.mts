// The only place of the configuration of an image that has to say the origin of its site (Spec 005, CA-48).
import { repeatedKeyPositions } from "../../../../apps/web/src/content/repeated-keys.ts"

const PLACE = ["config", "Labels", "io.portfolio.public-origin"] as const

const originIn = (text: string): unknown => {
  try {
    return PLACE.reduce<unknown>(
      (value, key) =>
        typeof value === "object" && value !== null && Object.hasOwn(value, key)
          ? Reflect.get(value, key)
          : undefined,
      JSON.parse(text)
    )
  } catch {
    // The parser quotes what it read.
    return undefined
  }
}

/**
 * The text of a configuration without the value of that label, when it is exactly this origin. Everything else
 * stays as it was written. A key that is repeated anywhere leaves no place that is right.
 */
export const withoutPublicOrigin = (config: Buffer, site: string): string => {
  const text = config.toString("utf8")
  if (originIn(text) !== site || repeatedKeyPositions(text).length > 0) return text
  const value = JSON.stringify(site)
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const [before, after] = [text.slice(0, at), text.slice(at + value.length)]
    // These bytes are the ones of the label only if changing them changes it.
    if (originIn(`${before}null${after}`) === null) return `${before}""${after}`
  }
  return text
}
