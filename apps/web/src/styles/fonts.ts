import geistMonoLatin from "@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url"
import geistLatin from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url"

/** Basic Latin and Latin-1: covers English and Brazilian Portuguese. */
const LATIN =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"

const face = (family: string, url: string) =>
  `@font-face{font-family:"${family}";font-style:normal;font-weight:100 900;` +
  // optional: a font that misses the first paint is not swapped in later, so text never shifts.
  `font-display:optional;src:url(${url}) format("woff2-variations");unicode-range:${LATIN}}`

/** Self-hosted Geist faces (Fontsource files) and the font preloaded for the first paint. */
export const FONT_FACES = [
  face("Geist Variable", geistLatin),
  face("Geist Mono Variable", geistMonoLatin),
].join("")

export const PRELOADED_FONTS = [geistLatin]
