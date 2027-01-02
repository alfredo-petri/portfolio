/** A text in each place where the readers of what is delivered look for it (Spec 005, CA-48). */
type Planted = {
  readonly name: string
  readonly kind: "html" | "file" | "map"
  readonly text: string
}

const inAttribute = (html: string): string =>
  html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
const frame = (html: string): string => `<iframe srcdoc="${inAttribute(html)}"></iframe>`
const base64 = (text: string): string => Buffer.from(text).toString("base64")
const mapOf = (source: string, fields: object = {}): string =>
  JSON.stringify({ version: 3, sources: [], sourcesContent: [source], mappings: "", ...fields })

/** What a page has around a text that it writes as it is, or around a URL with that text in its data. */
const pagesWith = (said: string): Readonly<Record<string, string>> => ({
  "a text": `<p>${said}</p>`,
  "a longer text": `<p>See ${said} there</p>`,
  "a text without an element": `${said}<p>a</p>`,
  "a textarea": `<textarea>${said}</textarea>`,
  "a title": `<title>${said}</title>`,
  "a template": `<template><p>${said}</p></template>`,
  "a page without scripts": `<noscript><p>${said}</p></noscript>`,
  "a drawing": `<svg><text>${said}</text></svg>`,
  "a section of a drawing": `<svg><text><![CDATA[${said}]]></text></svg>`,
  "a comment": `<!-- ${said} -->`,
  "an attribute": `<a href="${said}">a</a>`,
  "an attribute with spaces": `<a href=" ${said}">a</a>`,
  "an attribute between single quotes": `<a href='${said}'>a</a>`,
  "an attribute without quotes": `<a href=${said}>a</a>`,
  "an attribute after one that ends with a backslash": `<a title="a\\" href="${said}">a</a>`,
  "an attribute of a drawing": `<svg><image href="${said}"/></svg>`,
  "a style": `<style>a{background:url(${said})}</style>`,
  "a style between quotes": `<style>a{background:url("${said}") /* a */}</style>`,
  "a style in an attribute": `<p style="background:url('${said}')">a</p>`,
  "a style between quotes of entities": `<p style="background:url(&quot;${said}&quot;)">a</p>`,
  "a script": `<script>f("${said}")</script>`,
  "a script between single quotes": `<script>const a = '${said}'</script>`,
  "a template of a script": `<script>const a = \`${said}\`</script>`,
  "a script that writes a page": `<script>f("<a href=\\"${said}\\">a</a>")</script>`,
  "a script that writes a page with escapes": `<script>f("<a href=\\"${said.replace("data:", "d\\x61ta:")}\\">a</a>")</script>`,
  "a block of data": `<script type="application/json">{"a":"${said}"}</script>`,
  "the props of an island": `<astro-island props="{&quot;a&quot;:[0,&quot;${said}&quot;]}"></astro-island>`,
})

/** In each of them, `said` is also the whole of what a reader has to find. */
export const plantedTexts = (said: string): Planted[] => {
  const url = `data:text/plain;base64,${base64(said)}`
  const inPages = (html: string, name: string): Planted[] =>
    [html, frame(html), frame(frame(html)), frame(frame(frame(html)))].map((text, level) => ({
      ...{ name: level === 0 ? name : `${name}, in ${level} srcdoc`, kind: "html" as const, text },
    }))
  const pages = [
    ...Object.entries(pagesWith(said)),
    ...Object.entries(pagesWith(url)).map(
      ([name, html]) => [`a data URL in ${name}`, html] as const
    ),
  ].flatMap(([name, html]) => inPages(html, name))

  const code = `f("${url}")`
  const maps = {
    "the source of a map": mapOf(said),
    "a data URL in the source of a map": mapOf(code),
    "the name of a map": mapOf("", { names: [said] }),
    "the address of a map": mapOf("", { sources: [said] }),
    "the file of a map": mapOf("", { file: said }),
    "the root of a map": mapOf("", { sourceRoot: said }),
    "an unknown field of a map": mapOf("", { other: said }),
    "the address of a section of a map": JSON.stringify({ version: 3, sections: [{ url: said }] }),
    "a section of a map": JSON.stringify({
      version: 3,
      sections: [{ map: JSON.parse(mapOf(said)) }],
    }),
    "a map in the source of a map": mapOf(
      `a() //# sourceMappingURL=data:application/json;base64,${base64(mapOf(said))}`
    ),
  }
  const inMaps = Object.entries(maps).flatMap(([name, map]): Planted[] => {
    const line = `a()\n//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`
    const percents = encodeURIComponent(map).replaceAll("'", "%27")
    const block = `a{}/*# sourceMappingURL=data:application/json,${percents} */`
    return [
      { name, kind: "map", text: map },
      { name: `${name}, in a script file`, kind: "file", text: line },
      { name: `${name}, in a style file`, kind: "file", text: block },
      ...inPages(`<script>${line}</script>`, `${name}, in a script`),
      ...inPages(`<style>${block}</style>`, `${name}, in a style`),
    ]
  })

  const files = {
    "a script file": code,
    "a script file with escapes": `f("${url.replace("data:", "d\\x61ta:")}")`,
    "a style file": `a{background:url(${url})}`,
    "a style file with escapes": `a{background:url("${url.replace("data:", "\\64 ata:")}")}`,
    "a script file before its map": `${code}\n//# sourceMappingURL=data:application/json;base64,${base64(mapOf("a()"))}\n`,
    "the fragment of the URL of a map": `a()\n//# sourceMappingURL=data:application/json;base64,${base64(mapOf("a()"))}#${said}\n`,
    "a drawing file": `<svg xmlns="http://www.w3.org/2000/svg"><image href="${url}"/></svg>`,
  }
  const inFiles: Planted[] = [
    ...Object.entries(files).map(([name, text]) => ({ name, kind: "file", text }) as const),
    // Nobody decodes a name of a map, but its file has the whole URL.
    { name: "a data URL in a file of maps", kind: "map", text: mapOf("", { names: [code] }) },
  ]

  // The same URL again, where its data was already read, and after another one in the same text.
  const [link, paragraph] = [`<a href="${url}">a</a>`, `<p>${url}</p>`]
  const again = {
    "twice in a page": link + paragraph,
    "twice in an attribute and its page": link + frame(link),
    "twice in two pages": `${link}\0${link}`,
    "after another URL": `<p>data:,a ${url}</p>`,
    "after the same start": `<p>data:text/plain;base64,YQ== ${url}</p>`,
  }
  const repeated = Object.entries(again).map(
    ([name, text]): Planted => ({ name, kind: "html", text })
  )
  return [...pages, ...inMaps, ...inFiles, ...repeated]
}

/** What `spelledTexts` and `escapedTexts` write, and a reader has to find. */
export const SPELLED = "Invented café that nobody has"
const byName = (html: string): string => html.replaceAll("é", "&eacute;")

/**
 * The same text where its bytes do not have it: a letter by a name that only HTML knows, or elements that split it. Only
 * who reads the page as a browser does finds these.
 */
export const spelledTexts = (): Planted[] => {
  const [start = "", end = ""] = SPELLED.split("café")
  const named = Object.fromEntries(
    Object.entries(pagesWith(SPELLED)).filter(
      // HTML has no names in these: what they write is the text of a script, of a style or of a comment.
      ([name]) =>
        !/comment|script$|script (?!s)|style(?! in)|block of data|section|without quotes/.test(name)
    )
  )
  const inPieces = {
    "a text in pieces": `<p>${start}<b>café</b>${end}</p>`,
    "a text in pieces of pieces": `<p><i>${start}c<b>a</b></i>fé${end}</p>`,
    "a text in pieces beside a block": `<div>${start}<b>café</b>${end}<p>a</p></div>`,
    "a text in pieces after a block": `<div><p>a</p>${start}<b>café</b>${end}</div>`,
  }
  const written = (html: string) => `<iframe srcdoc="${byName(inAttribute(html))}"></iframe>`
  return [
    ...Object.entries(named).map(([name, html]) => [`${name}, by a name`, byName(html)] as const),
    ...Object.entries(inPieces),
    // Here the name is of the attribute, so the page in it has the letter.
    ...Object.entries(pagesWith(SPELLED)).map(
      ([name, html]) => [`${name}, in a srcdoc with a name`, written(html)] as const
    ),
  ].map(([name, text]) => ({ name, kind: "html", text }))
}

/** The places that the reader of a map opens: any other field, and the URL around it, is only a text. */
export const isReadInMaps = (name: string): boolean =>
  /of a map(?:, in |$)/.test(name) && !/unknown field|fragment/.test(name)

/** With as many levels of escapes as a reader undoes, so that the JSON of a map around it is one too many. */
export const escapedTexts = (): Planted[] =>
  plantedTexts(SPELLED.replace("é", String.raw`\x5cx5cxe9`)).filter(({ name }) =>
    isReadInMaps(name)
  )

/** With signs that another language would also undo, so only the reading of its own one keeps them. */
export const LITERAL = "Invented café at 50%41 that nobody has"
export const REFERENCE = "Invented café with &lt; that nobody has"
const IN_STYLE = `a::after{content:"${SPELLED.replace("é", String.raw`\e9 `)}"}`

/** What a file can write for a text, each one in the languages of its name. */
export const writtenTexts = (): { readonly said: string; readonly planted: Planted }[] => {
  const literals = {
    HTML: "&#233;",
    "a script in HTML": "&#92;xe9",
    "a style in HTML": "&#92;e9 ",
    "HTML in a script": String.raw`\x26#233;`,
    "a script in a script": String.raw`\\xe9`,
    "a style in a script": String.raw`\\e9 `,
  }
  const address = (text: string) => `f("https://example.com/?a=${text}")`
  return [
    ...Object.entries(literals).map(([name, letter]) => ({
      ...{ said: LITERAL, name, text: `f("${LITERAL.replace("é", letter)}")` },
    })),
    {
      ...{ said: REFERENCE, name: "an address" },
      text: address(REFERENCE.replaceAll(" ", "%20").replace("é", "%C3%A9")),
    },
    {
      ...{ said: SPELLED, name: "the query of an address" },
      text: address(encodeURIComponent(SPELLED).replaceAll("%20", "+")),
    },
    { said: SPELLED, name: "a style", text: IN_STYLE },
    { said: SPELLED, name: "a style in an address", text: address(encodeURIComponent(IN_STYLE)) },
  ].map(({ said, name, text }) => ({
    said,
    planted: { name: `a text as ${name} writes it`, kind: "file", text },
  }))
}

/** The same escapes on each side of a NUL, which ends a text and not the reading of the ones around it. */
export const textsBesideNul = (): ReturnType<typeof writtenTexts> => {
  const comment = `<p>a</p><!-- ${SPELLED.replace("é", "&#233;")} -->`
  const texts: ReturnType<typeof writtenTexts> = [
    ...writtenTexts(),
    { said: SPELLED, planted: { name: "a comment with an escape", kind: "html", text: comment } },
  ]
  return texts.flatMap(({ said, planted: { name, kind, text } }) => [
    { said, planted: { name: `${name}, before a NUL`, kind, text: `${text}\0a` } },
    { said, planted: { name: `${name}, after a NUL`, kind, text: `a\0${text}` } },
  ])
}

/** Base64 outside of any URL, which only the reader of the images opens: as it is, and with escapes in it. */
export const looseTexts = (): Planted[] => {
  const loose = base64(SPELLED)
  const escapes = loose.replaceAll(
    /(.)(?=(?:.{8})+$)/g,
    (one) => `\\x${one.charCodeAt(0).toString(16)}`
  )
  return [
    { name: "a Base64 of a script", kind: "file", text: `atob("${loose}")` },
    { name: "a Base64 with escapes", kind: "file", text: `atob("${escapes}")` },
  ]
}

/**
 * A whole file in the `url()` of a style, whose end depends on who reads it: a quote that CSS escapes, one that an
 * entity or a script writes, and comments that write another end. Only the right one gives all its bytes.
 */
export const styledTexts = (said: string): Planted[] => {
  const encoded = said.replaceAll(
    /[%"{}\\]/g,
    (one) => `%${one.charCodeAt(0).toString(16).padStart(2, "0")}`
  )
  const url = `data:application/json,${encoded}`
  const withoutQuotes = url.replaceAll("'", "%27")
  const withEscapes = `a{b:url(' ${url.replaceAll("'", "\\'")}') /* end */}`
  const withComment = `a{b:url("${withoutQuotes}" /* it's " */)}`
  const withEntity = `<p style="a:url(' ${withoutQuotes}&apos; /* note */) /* rest ') /* end */"></p>`
  const inScript = `<script>f("a:url(\\" ${withoutQuotes}\\" /* it's */)")</script>`
  const page = (html: string) => `<!doctype html><html><body>${html}</body></html>`
  return Object.entries({
    "a style with a quote of its own": withEscapes,
    "a style that an entity ends": page(withEntity),
    "a style that a script writes": page(inScript),
    "a style in the page of an attribute": page(frame(`<style>${withEscapes}</style>`)),
    "a style with a comment in a page of a page": page(
      frame(frame(`<style>${withComment}</style>`))
    ),
  }).map(([name, text]) => ({ name, kind: "file", text }))
}

/** A text of a single word, which is only told when it is a whole value. */
export const WORD = "Cajuína"
export const wordTexts = (): Planted[] => [
  // It has no delimiter there.
  {
    name: "a line of robots.txt",
    kind: "file",
    text: `User-agent: *\nAllow: /\nSitemap: ${WORD}\nHost: a\n`,
  },
  {
    name: "a word in pieces after a block",
    kind: "html",
    text: "<div><p>a</p>Caju<b>ína</b></div>",
  },
]
