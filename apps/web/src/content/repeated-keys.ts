/**
 * Where each key repeated in its own object starts. `JSON.parse` keeps only the last one, so this
 * reads the text again, and only after `JSON.parse` accepted it. Names are compared as they are
 * read, without escapes. The plan of the measurements also uses it, with no package installed.
 */
export const repeatedKeyPositions = (text: string): number[] => {
  const positions: number[] = []
  const openObjects: Set<string>[] = []
  let stringStart = 0
  let stringEnd = 0
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (character === '"') {
      stringStart = index++
      while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1
      stringEnd = index + 1
    } else if (character === "{") {
      openObjects.push(new Set())
    } else if (character === "}") {
      openObjects.pop()
    } else if (character === ":") {
      // Outside a string, a colon only follows a key, always of the innermost open object.
      const key = JSON.parse(text.slice(stringStart, stringEnd)) as string
      const keys = openObjects.at(-1)
      if (keys?.has(key)) positions.push(stringStart)
      keys?.add(key)
    }
  }
  return positions
}
