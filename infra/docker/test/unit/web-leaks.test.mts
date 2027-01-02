// The ways in which a text of the wrong content could hide in an image of the web, or in a page that is right
// but for it (Spec 005, CA-48). Everything here is invented.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { consumedContent, digestsOf } from "../../../../apps/web/src/content/origin.ts"
import { experienceItem, profileText, projectItem } from "../../../../apps/web/src/test/content.ts"
import { TEST_SEO_SENTINEL } from "../../../../apps/web/src/site/seo-origin.ts"
import { plantedTexts } from "../../../../apps/web/src/test/planted.ts"
import { testContentFiles } from "../../../../apps/web/src/test/test-content.ts"
import {
  appOf,
  directory,
  distOf,
  type Entry,
  FIELDS,
  homeOf,
  inAttribute,
  inText,
  LOCALES,
  MISSING,
  originOf,
  save,
  SITE,
  tar,
  write,
} from "../helpers/invented-web.mts"
import { statusesOf, waitForWeb } from "../helpers/web-answer.mts"
import {
  answerProblems,
  buildProblems,
  expectedOf,
  htmlTextPlaces,
  type Route,
} from "../helpers/web-build.mts"
import { imageTextProblems, installedPackages, type Originals } from "../helpers/web-layers.mts"
import { MARKS, messageOf, type Origin, placesIn } from "../helpers/web-texts.mts"

const SECRET = "SENTINEL-3b9f17"
const [REAL, INVENTED] = [originOf("site"), originOf("test")]
const DIRECTIONS = [
  [REAL, INVENTED],
  [INVENTED, REAL],
] as const
type Pair = readonly [Origin, Origin]

const layersOf = (
  t: TestContext,
  [own, other]: Pair,
  layers: readonly Buffer[],
  {
    labels = {},
    common = [],
    base = [],
    candidates = () => [],
  }: { labels?: object; common?: readonly string[] } & Partial<Originals> = {}
): string[] => {
  const { root, id } = save(t, layers, labels)
  return imageTextProblems(root, id, expectedOf(own, other, common, SITE), { base, candidates })
}
const consume = (folder: string, files: ReturnType<typeof testContentFiles>, served: string) => {
  const { plugin } = consumedContent(folder, digestsOf(files))
  const context = { environment: { name: "prerender" } }
  const code = `export default ${JSON.stringify(served)}`
  const module = plugin.transform.call(context, code, `${folder}profile.json?raw`)
  // The other three were not asked for, which is also said at the end.
  if (module) plugin.buildApp.handler()
}

const filesProblems = (
  t: TestContext,
  [own, other]: Pair,
  files: Readonly<Record<string, string | Buffer>>,
  common: readonly string[] = []
) =>
  buildProblems(
    write(directory(t), { ...distOf(own), ...files }),
    expectedOf(own, other, common, SITE)
  )
const SYSTEM = tar({ name: "usr/bin/node", content: "node" })
const tells = (problems: readonly string[], place: string, name: string) => {
  assert.ok(
    problems.some((problem) => problem.includes(place)),
    `${name}: nothing says ${place}`
  )
  assert.equal(problems.join().includes("Invented"), false, name)
}
// Every sign as a hexadecimal escape, with its space.
const inStyle = (text: string): string =>
  text.replaceAll(/["'\\&]/g, (one) => `\\${(one.codePointAt(0) ?? 0).toString(16)} `)
// As somebody writes it by hand: a backslash before a sign, and only a letter that is not ASCII by its number.
const inQuotedStyle = (text: string): string =>
  text
    .replaceAll(/["\\]/g, "\\$&")
    .replaceAll(/[^\0-\x7f]/g, (one) => `\\${(one.codePointAt(0) ?? 0).toString(16)} `)
// A string of a script that only has ASCII, as many bundlers write it.
const inScript = (value: unknown): string =>
  JSON.stringify(value).replaceAll(
    /[^\0-\x7f]/g,
    (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`
  )
const withHome = (origin: Origin, home: Partial<Origin["seo"]["en"]["home"]>): Origin => ({
  ...origin,
  seo: {
    en: { locale: "en", home: { ...origin.seo.en.home, ...home } },
    "pt-BR": { locale: "pt-BR", home: { ...origin.seo["pt-BR"].home, ...home } },
  },
})

describe("a mark of the test SEO in each place of a file or a page (CA-48)", () => {
  it("is found in every one of them by the reader of the images", () => {
    const { sought } = expectedOf(REAL, INVENTED, [], SITE)
    for (const [said, places] of [
      [`${TEST_SEO_SENTINEL}en-title`, ["the mark of the test SEO"]],
      ["ordinary-5e0a47-en-title", []],
    ] as const) {
      for (const { name, kind, text } of plantedTexts(said)) {
        const read = kind === "html" ? htmlTextPlaces : placesIn
        assert.deepEqual(read(text, sought), places, name)
      }
    }
  })
})

describe("a text of the other content in what should be code (CA-48)", () => {
  it("is found in a package or in the system, whatever the path, and after it was deleted", (t) => {
    for (const pair of DIRECTIONS) {
      const [own, other] = pair
      const app = tar(...appOf(own))
      for (const locale of LOCALES) {
        for (const field of FIELDS) {
          const place = `${other.source} SEO ${locale} ${field}`
          const content = `export default ${JSON.stringify(other.seo[locale].home[field])}`
          for (const name of ["app/node_modules/a/b.js", "usr/share/a", "etc/a", "var/lib/a"]) {
            const changed = tar({ name, content })
            tells(layersOf(t, pair, [SYSTEM, changed, app]), place, name)
            const gone = tar({ name: `${name.replace(/[^/]+$/, "")}.wh.b.js`, content: "" })
            tells(layersOf(t, pair, [SYSTEM, changed, gone, app]), place, `${name}, deleted`)
          }
        }
      }
    }
  })

  it("is only taken for a coincidence in the bytes of a known original", (t) => {
    const words = INVENTED.seo.en.home.title
    const place = "test SEO en title: in layer 2 of 2"
    const own = appOf(REAL)
    const root = directory(t)
    const store = "node_modules/.pnpm"
    const [body, scoped] = [`// ${words}\n`, `/* ${words} */`]
    write(root, {
      [`${store}/a@1.0.0/node_modules/a/lib/b.js`]: "// another version\n",
      [`${store}/a@2.0.0_c@1.0.0/node_modules/a/lib/b.js`]: body,
      [`${store}/a@2.0.0_c@1.0.0/node_modules/a/lib/size.js`]: "x".repeat(body.length),
      [`${store}/@d+e@1.0.0/node_modules/@d/e/f.js`]: scoped,
      // An installation has a file there, too.
      [`${store}/lock.yaml`]: "a: b",
      // Beside a package there are links to the ones that it needs.
      [`${store}/c@1.0.0/node_modules/c/lib/b.js`]: "other",
    })
    symlinkSync("../../../outside", join(root, store, "c@1.0.0/node_modules/linked"))
    const candidates = installedPackages(root)
    const problemsWith = (entries: readonly Entry[]) =>
      layersOf(t, [REAL, INVENTED], [SYSTEM, tar(...entries, ...own)], { candidates })

    // In a folder of another name, as another installation makes it.
    const inPackage = (name: string) => `app/node_modules/.pnpm/a@2.0.0/node_modules/${name}`
    assert.deepEqual(
      problemsWith([
        { name: inPackage("a/lib/b.js"), content: body },
        { name: "./app/node_modules/@d/e/f.js", content: scoped },
      ]),
      []
    )
    for (const [name, content] of [
      // One byte more, another file of the package, another package, and another folder.
      [inPackage("a/lib/b.js"), `${body} `],
      [inPackage("a/lib/size.js"), body],
      [inPackage("a/lib/other.js"), body],
      [inPackage("c/lib/b.js"), body],
      [inPackage("a"), body],
      ["app/dist/node_modules/a/lib/b.js", body],
      ["app/node_modules/a/../a/lib/b.js", body],
      ["app/node_modules/@d/f.js", scoped],
      ["usr/lib/node_modules/a/lib/b.js", body],
    ] as const) {
      assert.deepEqual(problemsWith([{ name, content }]), [place], name)
    }

    // A layer of the base is known by its digest, and one byte makes it another layer.
    const base = tar({ name: "usr/share/a", content: words })
    const digest = `sha256:${createHash("sha256").update(base).digest("hex")}`
    const withBase = (layer: Buffer) =>
      layersOf(t, [REAL, INVENTED], [SYSTEM, layer, tar(...own)], { base: [digest] })
    assert.deepEqual(withBase(base), [])
    assert.deepEqual(withBase(tar({ name: "usr/share/b", content: words })), [
      "test SEO en title: in layer 2 of 3",
    ])
    // A mark is nowhere by chance, not even there.
    const [mark] = MARKS
    assert.ok(mark)
    const marked = tar({ name: "usr/share/a", content: mark.text })
    const known = `sha256:${createHash("sha256").update(marked).digest("hex")}`
    assert.deepEqual(
      layersOf(t, [REAL, INVENTED], [SYSTEM, marked, tar(...own)], { base: [known] }),
      [`${mark.place}: in layer 2 of 3`]
    )
  })

  it("is found where the list of a layer cannot be read, or in a name", (t) => {
    const { title } = INVENTED.seo.en.home
    const own = appOf(REAL)
    const place = "test SEO en title: in layer 2 of 2"
    const broken = tar(...own, { name: "tmp/a", content: title })
    broken.write("9", broken.length - 1024 - 1024 + 148)
    assert.deepEqual(layersOf(t, [REAL, INVENTED], [SYSTEM, broken]), [place])
    const after = Buffer.concat([tar(...own), Buffer.from(title)])
    assert.deepEqual(layersOf(t, [REAL, INVENTED], [SYSTEM, after]), [place])
    const named = tar({ name: `tmp/${title}`, content: "" }, ...own)
    assert.deepEqual(layersOf(t, [REAL, INVENTED], [SYSTEM, named]), [place])
  })

  it("is found with the escapes of CSS, in any of their forms", (t) => {
    const other = withHome(INVENTED, { title: `Invented "título" fictício & outro` })
    const { title } = other.seo.en.home
    const hexOf = (character: string) => (character.codePointAt(0) ?? 0).toString(16)
    const forms: Record<string, string> = {
      "with a space after each": title.replaceAll(/[^\w ]/g, (one) => `\\${hexOf(one)} `),
      // A space after an escape is a part of it, so the one of the text needs another.
      "with six digits": title.replaceAll(
        /[^\w ]( ?)/g,
        (one, space: string) => `\\${hexOf(one).padStart(6, "0").toUpperCase()}${space}${space}`
      ),
      "with every letter": title.replaceAll(/./gu, (one) => `\\${hexOf(one)} `),
      "with a line that goes on": title.replaceAll('"', '\\"').replace(" ", " \\\n"),
    }
    for (const [name, form] of Object.entries(forms)) {
      const style = `a::after{content:"${form}"}`
      const place = "test SEO en title"
      tells(filesProblems(t, [REAL, other], { "client/_astro/a.css": style }), place, name)
      const map = JSON.stringify({ version: 3, sourcesContent: [style] })
      tells(
        filesProblems(t, [REAL, other], { "client/_astro/a.css.map": map }),
        place,
        `${name}, map`
      )
    }
  })

  it("is found one by one, also when it is neither the longest of its item nor has a mark", (t) => {
    const text = (language: string) => ({
      slug: `one-${language}`,
      title: `Example of ${language}`,
      description: `A much longer example of a text in ${language}.`,
    })
    const files = {
      projects: [projectItem({ text: { en: text("en"), "pt-BR": text("pt") } })],
      profile: { en: profileText({ specialties: ["Example of something"] }), "pt-BR": null },
    }
    for (const [own, source] of [
      [INVENTED, "site"],
      [REAL, "test"],
    ] as const) {
      const other = originOf(source, files)
      for (const [content, place] of [
        [text("en").title, "content projects item 1 text en title"],
        [text("pt").title, "content projects item 1 text pt-BR title"],
        ["Example of something", "content profile en specialties item 1"],
        ["Example headline", "content profile en headline"],
      ] as const) {
        const layer = tar({ name: "tmp/a", content })
        tells(layersOf(t, [own, other], [SYSTEM, layer, tar(...appOf(own))]), place, place)
      }
    }
  })

  it("finds each distinctive technology and stack phrase outside the content", (t) => {
    const technology = "Invented scheduler for copper clocks"
    const stack = "Invented renderer for paper lanterns"
    const shared = "Shared Database"
    const interfaceText = "Browser tooling"
    const file = "client/_astro/labels.js"
    const scriptOf = (value: string) => `const label = ${JSON.stringify(value)}`
    const cases = [
      [technology, "experience item 1 technologies item 2"],
      [stack, "projects item 1 stack item 2"],
    ] as const
    for (const [ownSource, otherSource] of [
      ["site", "test"],
      ["test", "site"],
    ] as const) {
      const own = originOf(ownSource, { projects: [projectItem({ stack: [shared] })] })
      const other = originOf(otherSource, {
        experience: [experienceItem({ technologies: ["PostgreSQL", technology, shared] })],
        projects: [projectItem({ stack: ["TypeScript", stack, interfaceText] })],
      })
      const pair = [own, other] as const
      const common = [interfaceText]
      const layered = (value: string) =>
        layersOf(
          t,
          pair,
          [SYSTEM, tar(...appOf(own), { name: `app/dist/${file}`, content: scriptOf(value) })],
          { common }
        )
      for (const [value, field] of cases) {
        const place = `${otherSource} content ${field}`
        assert.deepEqual(filesProblems(t, pair, { [file]: scriptOf(value) }, common), [
          `browser script 2: ${place}`,
        ])
        assert.deepEqual(layered(value), [`${place}: in layer 2 of 2`])
      }
      for (const value of ["PostgreSQL", "TypeScript", shared, interfaceText, "paper lanterns"]) {
        assert.deepEqual(filesProblems(t, pair, { [file]: scriptOf(value) }, common), [])
        assert.deepEqual(layered(value), [])
      }
    }
  })
})

describe("a text of the SEO out of its places (CA-48)", () => {
  it("is found in every other file, also when both contents have the same one", (t) => {
    const same = { title: "Invented title of both" }
    for (const pair of DIRECTIONS) {
      const [own, other] = pair.map((origin) => withHome(origin, same)) as [Origin, Origin]
      const json = JSON.stringify(same.title)
      const place = "SEO en title"
      // The control: it is in its places, and nothing is wrong.
      assert.deepEqual(filesProblems(t, [own, other], {}), [])
      assert.deepEqual(layersOf(t, [own, other], [SYSTEM, tar(...appOf(own))]), [])
      for (const [file, content] of Object.entries({
        "client/_astro/a.js": `const a = ${json}`,
        "server/main.js": `const a = ${json}`,
        "client/_astro/a.css": `a::after{content:${json}}`,
        "client/_astro/a.js.map": JSON.stringify({ sourcesContent: [`const a = ${json}`] }),
        "client/404.html": `<h1>a</h1><h1>b</h1><p>${same.title}</p>`,
      })) {
        tells(filesProblems(t, [own, other], { [file]: content }), place, file)
      }
      const labels = { a: same.title }
      tells(layersOf(t, [own, other], [SYSTEM, tar(...appOf(own))], { labels }), place, "labels")
      const source: Entry = { name: "src/apps/web/seo/en.json", content: `{"title":${json}}` }
      tells(
        layersOf(t, [own, other], [SYSTEM, tar(source), tar(...appOf(own))]),
        place,
        "a file of the source"
      )
    }
  })

  it("is found in its own page, which only has it in the ten places", (t) => {
    for (const pair of DIRECTIONS) {
      const [own] = pair
      for (const locale of LOCALES) {
        const page = locale === "en" ? "client/index.html" : "client/pt-br/index.html"
        for (const field of FIELDS) {
          const text = own.seo[locale].home[field]
          const place = `${own.source} SEO ${locale} ${field}`
          for (const [name, body] of Object.entries({
            "an inline script": `<script>const a = ${JSON.stringify(text)}</script>`,
            "an escaped script": `<script>const a = "${text.replaceAll("e", "\\u0065")}"</script>`,
            "the props of an island": `<astro-island props="${inText(JSON.stringify({ a: [0, text] }))}"></astro-island>`,
            "a data attribute": `<div data-a="${encodeURIComponent(text)}"></div>`,
            "a comment": `<!-- ${text} -->`,
            "another paragraph": `<p>${text}</p>`,
          })) {
            tells(
              filesProblems(t, pair, { [page]: homeOf(own, locale, body) }),
              place,
              `${name}, ${page}`
            )
          }
        }
      }
    }
  })

  it("is found beside a place that two names share, which is only taken out once", (t) => {
    for (const [own, other] of DIRECTIONS) {
      const { description } = own.seo.en.home
      const [name, property] = ['<meta name="description"', '<meta property="og:description"']
      const both = homeOf(own, "en")
        .replace(new RegExp(`${property}[^>]*>`), "")
        .replace(name, `${name} property="og:description"`)
      const tag = `property="og:description" content="${description}">`
      assert.ok(both.includes(tag))
      // The control: a single element may say both.
      assert.deepEqual(filesProblems(t, [own, other], { "client/index.html": both }), [])
      for (const field of FIELDS) {
        const beside = both.replace(tag, `${tag}<!--${other.seo.en.home[field]}-->`)
        const place = `${other.source} SEO en ${field}`
        assert.deepEqual(filesProblems(t, [own, other], { "client/index.html": beside }), [
          `client/index.html: ${place}, out of its places`,
        ])
        const entries = appOf(own).map((entry) =>
          entry.name === "app/dist/client/index.html" ? { ...entry, content: beside } : entry
        )
        tells(layersOf(t, [own, other], [SYSTEM, tar(...entries)]), place, "layer")
      }
    }
  })

  it("is found when it has what looks like an escape of another language", (t) => {
    for (const title of [
      String.raw`Invented \u0061 & more`,
      String.raw`Invented \x61 "quoted" & more`,
      "Invented 100%25 & more",
      String.raw`Invented \61 b & more`,
      // With the signs of the languages that write it, and what looks like an escape of another.
      String.raw`Invented "100%41" & 'a\b' ação`,
      String.raw`Invented "&amp;" & 'a\b' ação`,
    ]) {
      const other = withHome(INVENTED, { title })
      const place = "test SEO en title"
      const page = `<p>${inText(title)}</p>`
      for (const [name, content] of Object.entries({
        "an attribute": `<div data-a="${inAttribute(title)}"></div>`,
        "a text": page,
        "the props of an island": `<div data-a="${inText(inScript([0, title]))}"></div>`,
        "the props, with each sign by its number": `<div data-a="${inScript([0, title]).replaceAll(
          /[^\w ]/g,
          (one) => `&#x${(one.codePointAt(0) ?? 0).toString(16)};`
        )}"></div>`,
        "a page in a script": `<script>const a = ${inScript(page).replaceAll("<", "\\u003c").replaceAll("&", "\\u0026")}</script>`,
        "a script in a map": `<script type="text/plain">${JSON.stringify([`const a = ${inScript(title)}`])}</script>`,
        "an address": `<div data-a="${encodeURIComponent(title)}"></div>`,
        "an address in a script": `<script>const a = "/?a=${encodeURI(title)}"</script>`,
        "a style": `<style>a::after{content:"${inStyle(title)}"}</style>`,
        "the style of an element": `<div style="${inAttribute(`--a:"${inQuotedStyle(title)}"`)}"></div>`,
        "a style in a map": `<script type="text/plain">${JSON.stringify([inStyle(title)])}</script>`,
      })) {
        const home = homeOf(REAL, "en", content)
        tells(
          filesProblems(t, [REAL, other], { "client/index.html": home }),
          place,
          `${title}: ${name}`
        )
        const layer = tar({ name: "tmp/a.html", content })
        tells(
          layersOf(t, [REAL, other], [SYSTEM, layer, tar(...appOf(REAL))]),
          `${place}: in layer 2 of 3`,
          `${title}: ${name}, layer`
        )
      }
    }
  })

  it("is not the title of the page that is not found, though a menu may have the same word", (t) => {
    const own = withHome(REAL, { title: "Home" })
    const common = ["Home"]
    const title = "<title>Page not found · Página não encontrada</title>"
    const problemsWith = (page: string) =>
      filesProblems(t, [own, INVENTED], { "client/404.html": page }, common)
    assert.ok(MISSING.includes(title))
    const menu = MISSING.replace("<body>", '<body><nav><a href="/">Home</a></nav>')
    assert.deepEqual(problemsWith(menu), [])
    const wrong = ["client/404.html: the title of the interface"]
    for (const other of [
      "<title>Home</title>",
      "",
      title + title,
      `${title}<title>Home</title>`,
      "<title>Página não encontrada · Page not found</title>",
      "<title>Page not found</title>",
      title.replace("</title>", " · Home</title>"),
      title.replace("<title>", "<title> "),
      `<!-- ${title} -->`,
    ]) {
      assert.deepEqual(problemsWith(menu.replace(title, other)), wrong, other)
    }
    for (const more of [
      '<meta property="og:title" content="Home">',
      '<meta name="twitter:title" content="Home">',
      '<meta name="description" content="Home">',
      '<script type="application/ld+json">{"@type":"WebSite"}</script>',
    ]) {
      assert.deepEqual(
        problemsWith(menu.replace(title, title + more)),
        ["client/404.html: a description of another page"],
        more
      )
    }
    assert.deepEqual(problemsWith(MISSING.replace("<h1> Page not found </h1>", "<h1>Home</h1>")), [
      "client/404.html: the headings of the interface",
    ])
    // The same in a layer, also when a later one replaces it.
    const swapped = appOf(own).map((entry) =>
      entry.name === "app/dist/client/404.html"
        ? { ...entry, content: menu.replace(title, "<title>Home</title>") }
        : entry
    )
    assert.deepEqual(
      layersOf(t, [own, INVENTED], [SYSTEM, tar(...swapped), tar(...appOf(own))], { common }),
      ["client/404.html: the title of the interface: in layer 2 of 3"]
    )
  })

  it("is found in a data script that says its name twice", (t) => {
    const { title } = REAL.seo.en.home
    const name = `"name":${JSON.stringify(title)}`
    const page = homeOf(REAL, "en").replace(name, `"name":"${INVENTED.seo.en.home.title}",${name}`)
    // Whoever reads it only has the last one.
    tells(
      filesProblems(t, [REAL, INVENTED], { "client/index.html": page }),
      "test SEO en title, out of its places",
      "the first name"
    )
  })

  it("is found when it is a short sentence, in a page, a file, a layer or the configuration", (t) => {
    const heading = "Rá Ix"
    for (const [own, source] of [
      [INVENTED, "site"],
      [REAL, "test"],
    ] as const) {
      const profile = { en: profileText({ specialties: ["Zó Uq"] }), "pt-BR": null }
      const other = withHome(originOf(source, { profile }), { heading })
      const app = tar(...appOf(own))
      for (const [text, place] of [
        [heading, `${source} SEO en heading`],
        ["Zó Uq", `${source} content profile en specialties item 1`],
      ] as const) {
        for (const [name, body] of Object.entries({
          "a paragraph": `<p>${text}</p>`,
          "a comment": `<!--${text}-->`,
          "an inline script": `<script>const a = ${inScript(text)}</script>`,
          "the props of an island": `<div data-a="${inText(JSON.stringify({ a: [0, text] }))}"></div>`,
          "an address": `<a href="/?a=${encodeURIComponent(text)}">a</a>`,
        })) {
          const page = { "client/index.html": homeOf(own, "en", body) }
          tells(filesProblems(t, [own, other], page), `${place}, out of its places`, name)
        }
        for (const [file, content] of Object.entries({
          "client/404.html": MISSING.replace("</body>", `<p>${text}</p></body>`),
          "client/_astro/a.js": `const a = ${inScript(text)}`,
          "client/_astro/a.css": `a::after{content:"${inQuotedStyle(text)}"}`,
          "client/_astro/a.js.map": JSON.stringify({ sourcesContent: [`const a = "${text}"`] }),
        })) {
          tells(filesProblems(t, [own, other], { [file]: content }), place, file)
        }
        const layer = tar({ name: "src/a", content: `a ${text}` })
        const gone = tar({ name: "src/.wh.a", content: "" })
        // Here the heading is the same one in both languages.
        const places = text === heading ? [place, place.replace(" en ", " pt-BR ")] : [place]
        assert.deepEqual(
          layersOf(t, [own, other], [SYSTEM, layer, gone, app]),
          places.map((one) => `${one}: in layer 2 of 4`)
        )
        const configured = layersOf(t, [own, other], [SYSTEM, app], { labels: { a: text } })
        assert.deepEqual(
          configured,
          places.map((one) => `${one}: in the configuration`)
        )
      }
      // The controls: its own one in its places, longer words, one of its words, and one of the interface.
      assert.deepEqual(filesProblems(t, [withHome(own, { heading }), originOf(source)], {}), [])
      const words = homeOf(own, "en", "<p>DeRá Ixion, Rá, Ix</p>")
      assert.deepEqual(filesProblems(t, [own, other], { "client/index.html": words }), [])
      const menu = homeOf(own, "en", `<a href="/">${heading}</a>`)
      assert.deepEqual(filesProblems(t, [own, other], { "client/index.html": menu }, [heading]), [])
    }
  })

  it("is found when it is a single word or only signs, as the whole of a value", (t) => {
    const texts = { heading: "Cajuína", title: "\u{1F680}\u2728" }
    for (const [own, source] of [
      [INVENTED, "site"],
      [REAL, "test"],
    ] as const) {
      const pair = [own, withHome(originOf(source), texts)] as const
      const app = tar(...appOf(own))
      for (const field of ["heading", "title"] as const) {
        const text = texts[field]
        const place = `${source} SEO en ${field}`
        for (const [name, body] of Object.entries({
          "an element": `<p>${text}</p>`,
          "an element with spaces": `<p class="a">\n  ${text}\n</p>`,
          "an attribute": `<div data-a="${text}"></div>`,
          "an attribute between single quotes": `<div data-a='${text}'></div>`,
          "an attribute without quotes": `<div class="b" data-a=${text}></div>`,
          "a comment": `<!-- ${text} -->`,
          "a literal": `<script>f(${inScript(text)})</script>`,
          "a literal between single quotes": `<script>f('${text}')</script>`,
          "a template": `<script>f(\`${text}\`)</script>`,
          "the props of an island": `<div data-a="${inText(JSON.stringify({ a: [0, text] }))}"></div>`,
          "a literal of a style": `<style>a::after{content:"${inQuotedStyle(text)}"}</style>`,
          "a page in a script": `<script>const a = ${inScript(`<p>${text}</p>`)}</script>`,
        })) {
          const page = { "client/index.html": homeOf(own, "en", body) }
          tells(filesProblems(t, pair, page), `${place}, out of its places`, `${field}: ${name}`)
        }
        for (const [file, content] of Object.entries({
          "client/404.html": MISSING.replace("</body>", `<p>${text}</p></body>`),
          "client/_astro/a.js": `const a=[1,${inScript(text)}]`,
          "client/_astro/a.css": `a::after{content:"${inQuotedStyle(text)}"}`,
          "client/_astro/a.js.map": JSON.stringify({ sourcesContent: [`f("${text}")`] }),
          "server/main.js": `export const a = '${text}'`,
          "server/some.json": JSON.stringify([text]),
          "client/a.txt": `${text}\n`,
        })) {
          tells(filesProblems(t, pair, { [file]: content }), place, `${field}: ${file}`)
        }
        for (const content of [text, `f("${text}")`, `<b>${text}</b>`, `a\0${text}\0b`]) {
          const layer = tar({ name: "src/a", content })
          const gone = tar({ name: "src/.wh.a", content: "" })
          assert.deepEqual(
            layersOf(t, pair, [SYSTEM, layer, gone, app]),
            ["en", "pt-BR"].map((locale) => `${source} SEO ${locale} ${field}: in layer 2 of 4`)
          )
        }
        const labels = { a: text }
        tells(layersOf(t, pair, [SYSTEM, app], { labels }), `${place}: in the conf`, "a label")
        const { sought } = expectedOf(...pair, [], SITE)
        assert.ok(placesIn(JSON.stringify({ "x-a": text }), sought).includes(place))
      }
      // Its own one is right in its places, and wrong as the whole of any other value.
      const named = withHome(own, texts)
      const other = originOf(source)
      assert.deepEqual(filesProblems(t, [named, other], {}), [])
      assert.deepEqual(layersOf(t, [named, other], [SYSTEM, tar(...appOf(named))]), [])
      const again = homeOf(named, "en", `<p>${texts.heading}</p>`)
      assert.deepEqual(
        filesProblems(t, [named, other], { "client/index.html": again }),
        ["en", "pt-BR"].map(
          (locale) => `client/index.html: ${named.source} SEO ${locale} heading, out of its places`
        )
      )
    }
  })

  it("is not found in a longer value, in code, or where it is known to be of something else", (t) => {
    const [heading, title] = ["Cajuína", "\u{1F680}\u2728"]
    const other = withHome(INVENTED, { heading, title })
    const pair = [REAL, other] as const
    const script = `class ${heading}{};const a=b>${heading},c=${heading} <d,e="${heading}s"`
    const files = {
      "client/index.html": homeOf(
        REAL,
        "en",
        `<p>opens ${heading} by the keys</p><p>a Caju<b>ína</b></p><p>\u{1F680} ${title}!</p>`
      ),
      "client/_astro/a.js": script,
      "client/_astro/a.css": `.${heading}{color:red}a::after{content:"\u2728"}`,
      "server/main.js": `export { ${heading} };const a = "a ${heading}", b = "${title} a"`,
    }
    assert.deepEqual(filesProblems(t, pair, files), [])

    // What a paragraph shows is a single value, however its elements split it.
    for (const split of ["Caju<b>ína</b>", "<i>Ca</i>ju<b><i>í</i>na</b>"]) {
      const page = { "client/index.html": homeOf(REAL, "en", `<p>${split}</p>`) }
      assert.deepEqual(
        filesProblems(t, pair, page),
        ["en", "pt-BR"].map(
          (locale) => `client/index.html: test SEO ${locale} heading, out of its places`
        )
      )
    }

    // A whole message of the interface, or a whole text of its own content, may be there.
    const words = { "client/_astro/a.js": `f("${heading}", "${title}")` }
    assert.deepEqual(filesProblems(t, pair, words, [heading, title]), [])
    const specialties = [heading, title]
    const profile = { en: profileText({ specialties }), "pt-BR": null }
    assert.deepEqual(filesProblems(t, [originOf("site", { profile }), other], words), [])
    // A longer message does not say that this one is of the interface. Nobody knows, so it is refused.
    const places = ["en", "pt-BR"].map((locale) => `browser script 1: test SEO ${locale} heading`)
    const word = { "client/_astro/a.js": `f("${heading}")` }
    assert.deepEqual(filesProblems(t, pair, word, [`${heading} menu`]), places)

    // In a package it is refused too, unless the file has the bytes of the known one.
    const root = directory(t)
    const body = `module.exports = "${heading}"`
    write(root, { "node_modules/.pnpm/a@1.0.0/node_modules/a/b.js": body })
    const candidates = installedPackages(root)
    const layerWith = (content: string) => {
      const name = "app/node_modules/a/b.js"
      return layersOf(t, pair, [SYSTEM, tar({ name, content }, ...appOf(REAL))], { candidates })
    }
    assert.deepEqual(layerWith(body), [])
    assert.deepEqual(
      layerWith(`${body} `),
      ["en", "pt-BR"].map((locale) => `test SEO ${locale} heading: in layer 2 of 2`)
    )
  })

  // What `/`, `/missing` and the others answer when one of the two pages has another body.
  const answering = (t: TestContext, [own, other]: Pair, route: "/" | "/missing", html: string) => {
    const files = distOf(own)
    const page = (file: string, status = 200) => ({
      status,
      headers: { "x-robots-tag": "noindex" },
      body: Buffer.from(files[file] ?? ""),
    })
    const health = {
      status: 200,
      headers: {},
      body: Buffer.from('{"status":"ok","version":"1.2.3"}'),
    }
    const answers = {
      "/": page("client/index.html"),
      "/pt-br": page("client/pt-br/index.html"),
      "/missing": page("client/404.html", 404),
      "/health/ready": health,
      "/health/live": health,
    } satisfies Record<Route, unknown>
    const changed = { ...answers, [route]: { ...answers[route], body: Buffer.from(html) } }
    const expected = expectedOf(own, other, [], SITE)
    const indexed = { version: "1.2.3", indexed: false }
    return answerProblems(changed, write(directory(t), files), expected, indexed)
  }

  it("is found when HTML writes it with a name for a letter, wherever a browser reads it", (t) => {
    const texts = { heading: "Cajuína", description: "Invented café that nobody has" }
    const written = {
      heading: "Caju&iacute;na",
      description: "Invented caf&eacute; that nobody has",
    }
    for (const [own, source] of [
      [INVENTED, "site"],
      [REAL, "test"],
    ] as const) {
      const pair = [own, withHome(originOf(source), texts)] as const
      for (const field of ["heading", "description"] as const) {
        const text = written[field]
        const again = text.replaceAll("&", "&amp;")
        const place = `${source} SEO en ${field}`
        for (const [name, body] of Object.entries({
          "a paragraph": `<p>${text}</p>`,
          "a paragraph in two lines": `<p>\n  ${text}\n</p>`,
          "an attribute": `<div title="${text}"></div>`,
          "an attribute without quotes": `<div title=${text.replaceAll(" ", "&#32;")}></div>`,
          "something hidden": `<div hidden><b>${text}</b></div>`,
          "a template": `<template><p>${text}</p></template>`,
          "a template in another one": `<template><template>${text}</template></template>`,
          "a page without scripts": `<noscript><p>${text}</p></noscript>`,
          "a drawing": `<svg><title>${text}</title></svg>`,
          "a page in an attribute": `<iframe srcdoc="&lt;p&gt;${again}&lt;/p&gt;"></iframe>`,
        })) {
          const page = { "client/index.html": homeOf(own, "en", body) }
          tells(filesProblems(t, pair, page), `${place}, out of its places`, `${field}: ${name}`)
          const missing = MISSING.replace("</body>", `${body}</body>`)
          tells(filesProblems(t, pair, { "client/404.html": missing }), place, `404: ${name}`)
        }
        const home = homeOf(own, "en", `<p>${text}</p>`)
        const missing = MISSING.replace("</body>", `<p>${text}</p></body>`)
        tells(answering(t, pair, "/", home), `/: ${place}, out of its places`, "the answer of /")
        tells(answering(t, pair, "/missing", missing), `/missing: ${place}`, "the answer of a 404")
        const other = { "client/other.html": `<p>${text}</p>` }
        tells(filesProblems(t, pair, other), `other page 1: ${place}`, "another page")
        // A page that is not a text has no place that is right, and is read all the same.
        const broken = Buffer.concat([Buffer.from(home), Buffer.from([0xff])])
        tells(filesProblems(t, pair, { "client/index.html": broken }), place, "broken bytes")

        const app = appOf(own)
        const replaced = (file: string, content: string) =>
          tar(...app.map((entry) => (entry.name === file ? { ...entry, content } : entry)))
        for (const [file, content, said] of [
          ["app/dist/client/index.html", home, `client/index.html: ${place}, out of its places`],
          ["app/dist/client/404.html", missing, place],
        ] as const) {
          const layers = [SYSTEM, replaced(file, content), tar(...app)]
          tells(layersOf(t, pair, layers), `${said}: in layer 2 of 3`, file)
        }
        const page = tar({ name: "src/old/a.html", content: `<p>${text}</p>` })
        const gone = tar({ name: "src/old/.wh.a.html", content: "" })
        const layers = [SYSTEM, page, gone, tar(...app)]
        tells(layersOf(t, pair, layers), `${place}: in layer 2 of 4`, "a page")
      }
      // Its own one is right in its places, however HTML writes it, and wrong in any other.
      const named = withHome(own, texts)
      const other = originOf(source)
      const right = homeOf(named, "en").replaceAll("é", "&eacute;").replaceAll("í", "&iacute;")
      assert.ok(right.includes(written.description) && right.includes(written.heading))
      assert.deepEqual(filesProblems(t, [named, other], { "client/index.html": right }), [])
      const copied = right.replace("</main>", `<p>${written.description}</p></main>`)
      const where = `${named.source} SEO`
      assert.deepEqual(
        filesProblems(t, [named, other], { "client/index.html": copied }),
        ["en", "pt-BR"].map(
          (locale) => `client/index.html: ${where} ${locale} description, out of its places`
        )
      )
    }
  })

  it("may be the name of the island of the theme, only where Astro writes it", (t) => {
    const title = "ThemeToggle"
    const label = messageOf("en", "theme", "label")
    // A bare client:load passes true; Astro writes opts with its own HTML escaping.
    const opts = (json: string) => json.replaceAll('"', "&quot;")
    const jsonOptions = `{"name":"${title}","value":true}`
    const options = opts(jsonOptions)
    const attributes = {
      uid: "Z1a",
      prefix: "r0",
      "component-url": "/_astro/ThemeToggle.B1_c-d.js",
      "component-export": title,
      "renderer-url": "/_astro/client.C2e.js",
      props: inAttribute(JSON.stringify({ label: [0, label] })),
      ssr: "",
      client: "load",
      opts: options,
    }
    const islandOf = (changed: Readonly<Record<string, string>> = {}, more = ""): string => {
      const own = Object.entries({ ...attributes, ...changed })
      const written = own
        .map(([name, value]) => (value === "" ? name : `${name}="${value}"`))
        .join(" ")
      const button = `<button aria-label="${inAttribute(label)}">${label}</button>`
      return `<astro-island ${written}${more}>${button}</astro-island>`
    }
    const inHeader = (island: string) => `<header><div>${island}</div></header>`
    const homeWith = (own: Origin, body: string) =>
      homeOf(own, "en").replace("<main>", `${body}<main>`)
    const common = [label]
    const refusedBy = (pair: Pair, body: string, source: string) =>
      filesProblems(t, pair, { "client/index.html": homeWith(pair[0], body) }, common).some(
        (problem) => problem === `client/index.html: ${source} SEO en title, out of its places`
      )
    for (const [pair, source] of [
      [[REAL, withHome(INVENTED, { title })], "test"],
      [[INVENTED, withHome(REAL, { title })], "site"],
      [[withHome(REAL, { title }), INVENTED], "site"],
    ] as const) {
      const [own] = pair
      const page = homeWith(own, inHeader(islandOf()))
      assert.deepEqual(filesProblems(t, pair, { "client/index.html": page }, common), [])
      const layer = appOf(own).map((entry) =>
        entry.name === "app/dist/client/index.html" ? { ...entry, content: page } : entry
      )
      assert.deepEqual(layersOf(t, pair, [SYSTEM, tar(...layer)], { common }), [])

      const wrong: Record<string, string> = {
        "another attribute of it": inHeader(islandOf({}, ` data-a="${title}"`)),
        "the same attribute twice": inHeader(islandOf({}, ` component-export="${title}"`)),
        "a label that is not the one of the switch": inHeader(
          islandOf({ props: inAttribute(JSON.stringify({ label: [0, `${label}s`] })) })
        ),
        "one more field in its props": inHeader(
          islandOf({ props: inAttribute(JSON.stringify({ label: [0, label], other: [0, "a"] })) })
        ),
        "the props of a menu": inHeader(
          islandOf({ props: inAttribute(JSON.stringify({ labels: [0, { label: [0, label] }] })) })
        ),
        "its props": inHeader(islandOf({ props: inAttribute(`{"a":[0,"${title}"]}`) })),
        "its text": inHeader(islandOf().replace(`>${label}<`, `>${title}<`)),
        "another element": inHeader(`<div component-export="${title}"></div>${islandOf()}`),
        "two islands": inHeader(islandOf() + islandOf()),
        "an island that is not in the header": islandOf(),
        "an island of another file": inHeader(islandOf({ "component-url": "/_astro/a.B1.js" })),
        "an island of another place": inHeader(
          islandOf({ "component-url": "https://example.com/_astro/ThemeToggle.B1.js" })
        ),
        "an island that waits": inHeader(islandOf({ client: "idle" })),
        "an island in a template": `<template>${inHeader(islandOf())}</template>`,
        "a script": `${inHeader(islandOf())}<script>f("${title}")</script>`,
        "a paragraph": `${inHeader(islandOf())}<p>${title}</p>`,
        "the options value": inHeader(
          islandOf({ opts: opts(`{"name":"${title}","value":"${title}"}`) })
        ),
        "a duplicate name key": inHeader(
          islandOf({ opts: opts(`{"name":"other","name":"${title}","value":true}`) })
        ),
        "a duplicate value key": inHeader(
          islandOf({ opts: opts(`{"name":"${title}","value":false,"value":true}`) })
        ),
        "another options field": inHeader(
          islandOf({ opts: opts(`{"name":"${title}","value":true,"other":"${title}"}`) })
        ),
        "an unexpected value": inHeader(islandOf({ opts: opts(`{"name":"${title}","value":""}`) })),
        "a second opts attribute with the same value": inHeader(islandOf({}, ` opts="${options}"`)),
        "a second opts attribute without the name": inHeader(
          islandOf({}, ` opts="${opts('{"name":"other","value":true}')}"`)
        ),
        "the options under another attribute": inHeader(islandOf({}, ` data-options="${options}"`)),
        "the options on another element": inHeader(`<div opts="${options}"></div>${islandOf()}`),
        "the options in a data script": `${inHeader(islandOf())}<script type="application/json">${jsonOptions}</script>`,
      }
      const open = Object.keys(wrong).filter((name) => !refusedBy(pair, wrong[name] ?? "", source))
      assert.deepEqual(open, [])
      // The page that is not found has no island at all.
      const missing = MISSING.replace("</body>", `${inHeader(islandOf())}</body>`)
      tells(
        filesProblems(t, pair, { "client/404.html": missing }, common),
        `client/404.html: ${source} SEO en title`,
        "404"
      )
    }
  })

  it("is only looked for by its field when it is too short, a number or a sign of the code", (t) => {
    for (const text of ["Ox", "Oca", "2027", "\u2192", "\u00b7", "--", "{}"]) {
      const pair = [REAL, withHome(INVENTED, { heading: text })] as const
      const json = JSON.stringify(text)
      const code = { "client/_astro/a.js": `f(${json});const a = '${text}'`, "client/a.txt": text }
      assert.deepEqual(filesProblems(t, pair, code), [], text)
      tells(
        filesProblems(t, pair, { "server/main.js": `const a={heading:${json}}` }),
        "test SEO en heading",
        text
      )
    }
  })

  it("is not taken for a word that the interface or the code may have", (t) => {
    // Short, a single word, and a message of the interface.
    const own = withHome(REAL, { heading: "Home", title: "Theme", description: "Skip to content" })
    const words = `<a href="#main">Skip to content</a><nav><a href="/">Home</a></nav>`
    const island = `<div data-props="${inText(JSON.stringify({ label: [0, "Theme"] }))}"></div>`
    const files = {
      "client/index.html": homeOf(own, "en", words + island),
      "client/pt-br/index.html": homeOf(own, "pt-BR", words + island),
      "client/_astro/a.js": `const Theme = "Theme", label = "Home", a = "Skip to content"`,
      "client/_astro/a.css": ".Home{color:red}",
    }
    const common = ["Skip to content", "Home", "Theme"]
    for (const pair of [
      [own, INVENTED],
      [own, withHome(INVENTED, own.seo.en.home)],
    ] as const) {
      assert.deepEqual(filesProblems(t, pair, files, common), [])
      const entries = Object.entries({ ...distOf(own), ...files }).map(([name, content]) => ({
        name: `app/dist/${name}`,
        content: content.toString(),
      }))
      assert.deepEqual(layersOf(t, pair, [SYSTEM, tar(...entries)], { common }), [])
      // With the name of its field, it is the SEO and not a word.
      const leaked = `const seo = {home:{heading:"Home",title:"Theme"}}`
      tells(
        filesProblems(t, pair, { ...files, "client/_astro/b.js": leaked }, common),
        "SEO en title",
        "a file of the SEO in a script"
      )
    }
  })
})

describe("bytes of the content that the pages consume (CA-48)", () => {
  it("are the ones that were checked, and not others that are read as the same text", (t) => {
    const folder = `${directory(t)}/`
    const profile = JSON.stringify({ en: `${SECRET} \uFFFD` })
    const files = { ...testContentFiles(), profile }
    write(folder, { "profile.json": profile })
    assert.doesNotThrow(() => consume(folder, files, profile))

    // What a loader that replaces bytes gives of this file is the very text that was checked.
    const [before = "", after = ""] = profile.split("\uFFFD")
    const broken = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)])
    assert.equal(broken.toString("utf8"), profile)
    write(folder, { "profile.json": broken })
    const said = (() => {
      try {
        consume(folder, files, profile)
      } catch (error) {
        return error instanceof Error ? `${error.message}${error.stack ?? ""}` : ""
      }
      return "accepted"
    })()
    assert.match(said, /profile\.json/)
    assert.equal(said.includes(SECRET), false)
    rmSync(join(folder, "profile.json"))
    assert.throws(() => consume(folder, files, profile), /profile\.json/)
  })
})

describe("what the web of a container says (CA-48)", () => {
  it("is not a health with a repeated key, whose first value nobody would see", (t) => {
    const dist = write(directory(t), distOf(REAL))
    const page = (file: string, status = 200) => ({
      status,
      headers: { "x-robots-tag": "noindex" },
      body: Buffer.from(distOf(REAL)[file] ?? ""),
    })
    const health = (text: string) => ({ status: 200, headers: {}, body: Buffer.from(text) })
    const good = '{"status":"ok","version":"1.2.3"}'
    const problemsWith = (text: string) =>
      answerProblems(
        {
          "/": page("client/index.html"),
          "/pt-br": page("client/pt-br/index.html"),
          "/missing": page("client/404.html", 404),
          "/health/ready": health(text),
          "/health/live": health(good),
        } satisfies Record<Route, unknown>,
        dist,
        expectedOf(REAL, INVENTED, [], SITE),
        { version: "1.2.3", indexed: false }
      )
    assert.deepEqual(problemsWith(good), [])
    for (const text of [
      `{"status":"${SECRET}","status":"ok","version":"1.2.3"}`,
      `{"\\u0073tatus":"${SECRET}","status":"ok","version":"1.2.3"}`,
      `{"status":"ok","version":"${SECRET}","version":"1.2.3"}`,
    ]) {
      assert.deepEqual(problemsWith(text), ["/health/ready: is not the expected health"])
    }
  })

  it("is not repeated when it ends before it is ready", async () => {
    const asked: string[] = []
    for (const mode of ["production", "isolated"]) {
      await assert.rejects(
        waitForWeb("container", mode, (args) => {
          asked.push(String(args[0]))
          const output = { status: 0, stdout: "", stderr: "" }
          if (args[0] === "logs") {
            return { ...output, stdout: `${SECRET} out`, stderr: `${SECRET} error` }
          }
          // The two forms in which Docker may be asked for the state.
          return {
            ...output,
            stdout: String(args[2]).includes("Running") ? "false\n" : "exited 78\n",
          }
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal(`${error.message}${error.stack ?? ""}`.includes(SECRET), false, mode)
          assert.match(error.message, new RegExp(`^web ${mode}: `))
          assert.match(error.message, /exited/)
          assert.match(error.message, /\b78\b/)
          return true
        }
      )
    }
    assert.equal(asked.includes("logs"), false)
    // Docker may fail, or say something that is not a state.
    for (const output of [
      { status: 1, stdout: `exited ${SECRET}` },
      { status: 0, stdout: `${SECRET} 1` },
      { status: 0, stdout: `exited ${SECRET}` },
      { status: 0, stdout: `exited 1 ${SECRET}` },
    ]) {
      await assert.rejects(
        waitForWeb("container", "isolated", () => output),
        {
          message: "web isolated: unknown before it was ready, with code unknown",
        }
      )
    }
  })

  it(
    "is not waited for without an end, not even before its headers",
    { timeout: 5_000 },
    async () => {
      const started = Date.now()
      let asked = 0
      const found = await statusesOf(
        ({ path }, answered) => {
          asked += 1
          if (path === "/") queueMicrotask(() => answered({ statusCode: 200, resume: () => {} }))
          return { on: () => undefined }
        },
        ["/", "/a", "/b", "/c"],
        50
      )
      assert.deepEqual(found, [200, null, null, null])
      // One limit for all of them, and nothing is asked after it.
      assert.equal(asked, 2)
      assert.ok(Date.now() - started < 2_000)
    }
  )
})
