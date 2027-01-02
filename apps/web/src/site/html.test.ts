import { describe, expect, it } from "vitest"

import { urlPage } from "./data-urls.ts"
import { addHeadScript, htmlSearchValues, htmlValues, locatedTags } from "./html.ts"

const SRC = "/_astro/example.0123456789.js"
const TAG = `<script type="module" src="${SRC}"></script>`

/** `@@` is where the head really ends, and is not in the page. */
const cases: Record<string, string> = {
  "a plain page": "<html><head><title>a</title>@@</head><body><p>b</p></body></html>",
  "an attribute":
    '<head><meta name="description" content="a </head> &quot;b&quot;">@@</head><body></body>',
  "an attribute in single quotes": "<head><meta content='</head>'>@@</head>",
  "a comment": "<head><!-- </head> --><title>a</title>@@</head><body></body>",
  "a script": '<head><script>const a = "</head>"</script>@@</head><body></body>',
  "a data script": '<head><script type="application/ld+json">{"a":"</head>"}</script>@@</head>',
  "a style": '<head><style>a::after{content:"</head>"}</style>@@</head><body></body>',
  "a title": "<head><title>a </head> b</title>@@</head><body></body>",
  "a text after it": "<head><title>a</title>@@</head><body><p>b</head></p></body>",
  "an attribute after it": '<head>@@</head><body><p title="</head>">b</p></body>',
  "another case and spaces": "<HEAD><title>a</title>@@</HEAD  ><body></body>",
  "every kind of line break, an emoji and a mark":
    "\uFEFF<!doctype html>\r\n<html>\r<head>\n<title>\u{1F600} é</title>\r\n@@</head>\r\n<body>\u{1F600}</body></html>\r\n",
}

describe("script at the end of the head of a page", () => {
  it.each(Object.entries(cases))(
    "goes before the real end, with </head> in %s",
    (_name, marked) => {
      const [before = "", after = ""] = marked.split("@@")
      // Every other byte stays as it was.
      expect(addHeadScript(before + after, SRC)).toBe(before + TAG + after)
    }
  )

  it("is there once, and only counts where the browser would run it", () => {
    const page = "<head><title>a</title></head><body></body>"
    const added = addHeadScript(page, SRC) ?? ""
    expect(addHeadScript(added, SRC)).toBeUndefined()
    // A browser runs it wherever it is, also where nobody sees anything.
    for (const place of [
      TAG,
      `<div hidden>${TAG}</div>`,
      `<svg><foreignObject>${TAG}</foreignObject></svg>`,
    ]) {
      const html = page.replace("<body>", `<body>${place}`)
      expect(addHeadScript(html, SRC), place).toBeUndefined()
    }
    // The same words are not the script when nothing runs them.
    for (const inert of [
      `<!-- ${TAG} -->`,
      `<template>${TAG}</template>`,
      `<noscript>${TAG}</noscript>`,
      `<script type="application/json">"${TAG.replace("</script>", "")}"</script>`,
      `<meta content='${TAG}'>`,
    ]) {
      const html = page.replace("<title>", `${inert}<title>`)
      expect(addHeadScript(html, SRC), inert).toBe(html.replace("</title>", `</title>${TAG}`))
    }
  })

  it("is not added to what has no end of a head", () => {
    for (const html of [
      "",
      "<p>a</p>",
      "<head><title>a</title><body></body>",
      "<!-- </head> -->",
    ]) {
      expect(addHeadScript(html, SRC), html).toBeUndefined()
    }
  })
})

describe("HTML used in the image checks", () => {
  it("yields each contiguous inline group once, as well as its nodes and attributes", () => {
    const inline = `<span>${"<em>".repeat(12)}second${"</em>".repeat(12)}</span>`
    const html = `<p data-probe="ordinary">first ${inline}</p><p>third</p>`
    const values = [...htmlValues(html)]
    expect(values).toEqual(expect.arrayContaining(["ordinary", "first ", "second", "third"]))
    expect(values.filter((value) => value === "first second")).toHaveLength(1)
    expect(values).not.toContain("first secondthird")
  })

  it("keeps original attribute offsets and marks duplicates only on their own tag", () => {
    const html =
      '\uFEFF<div id="one" id="two"><astro-island title="exemple &amp; é"></astro-island>' +
      '<astro-island title="one" TITLE="two"></astro-island></div>'
    const tags = locatedTags(html, "astro-island")
    expect(tags.map(({ duplicateAttributes }) => duplicateAttributes)).toEqual([false, true])
    const title = tags[0]?.element.sourceCodeLocation?.attrs?.["title"]
    expect(title).toBeDefined()
    expect(html.slice(title?.startOffset, title?.endOffset)).toBe('title="exemple &amp; é"')
  })

  it("reads an iframe page through three levels, including its noscript and template", () => {
    const frame = (html: string) => {
      const escaped = html
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${escaped}"></iframe>`
    }
    const page = "<body><noscript><template><p>inside</p></template></noscript></body>"
    const nested = frame(frame(frame(page)))
    expect([...htmlValues(nested)]).toContain("inside")
    expect([...htmlValues(frame(nested))]).not.toContain("inside")
  })

  it("gives the bytes of each page in an attribute before what that page shows", () => {
    const inner = `<p title="c">d</p>`
    const middle = `<iframe srcdoc='${inner}'></iframe><p>b</p>`
    const html = `<p>a</p><iframe srcdoc="${middle.replaceAll('"', "&quot;")}"></iframe><p>e</p>`
    expect([...htmlValues(html)]).toEqual(["a", middle, inner, "c", "d", "b", "e"])
    const page = urlPage()
    const values = [...htmlSearchValues(html, page)]
    const written = values.flatMap(({ writes }) => (writes ? [writes] : []))
    expect(new Set(written).size).toBe(2)
    for (const [index, { shownBy }] of values.entries()) {
      // What shows a value is the page itself or one whose bytes are already here.
      const before = values.slice(0, index).map(({ writes }) => writes)
      expect(shownBy === page || before.includes(shownBy), `${index}`).toBe(true)
    }
  })

  it("keeps the context of text, scripts, attributes and each srcdoc", () => {
    const child = '<script type="module">inside</script>'
    const frame = child.replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const html =
      '<script type="text/plain">data</script><script src="/outside.js">fallback</script>' +
      '<script data-type="text/plain" language="javascript">classic</script>' +
      '<style>style</style><p title="attribute">first <em>second</em></p>' +
      `<iframe srcdoc="${frame}"></iframe>`
    const values = [...htmlSearchValues(html)]
    const contextOf = (text: string) => values.find((value) => value.text === text)?.urlContext
    for (const text of ["data", "fallback", "style", "attribute", "first ", "first second"]) {
      expect(contextOf(text), text).toBe("text")
    }
    expect(contextOf("classic")).toBe("script")
    expect(contextOf("inside")).toBe("script")
    expect(values.find(({ text }) => text === child)).toMatchObject({ rawHtml: true })
    expect(contextOf(child)).toBe("page")
    for (const name of ["textarea", "title", "xmp", "noframes"]) {
      const value = [...htmlSearchValues(`<${name}>${child}</${name}>`)].find(
        ({ text }) => text === child
      )
      expect(value?.urlContext, name).toBe("text")
    }
    // The bytes follow the same rule of the parser: see writtenDataUrlsIn().
    for (const [start, context] of [
      ["<select><title></select>", "script"],
      ["<select><svg>", "script"],
      ["<select><td><title></select>", "script"],
      ["<table><td><select><td><title>", undefined],
      ["<select><input><title>", undefined],
      ["<select><textarea>", undefined],
    ] as const) {
      const value = [...htmlSearchValues(`${start}${child}`)].find(({ text }) => text === "inside")
      expect(value?.urlContext, start).toBe(context)
    }
  })
})
