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
    "a drawing file": `<svg xmlns="http://www.w3.org/2000/svg"><image href="${url}"/></svg>`,
  }
  const inFiles = Object.entries(files).map(
    ([name, text]): Planted => ({ name, kind: "file", text })
  )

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
