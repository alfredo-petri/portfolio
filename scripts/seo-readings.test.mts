// Every reading of the check of the SEO texts is needed (Spec 005, CA-48). Each one is found in the code, taken out
// by itself, only in memory, and then a text of `planted.ts` has to pass unseen. A reading that nothing would miss
// has to be in `REDUNDANT`, with its reason. Rules: aicontext/testes.md.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join, resolve } from "node:path"
import { after, describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import * as ts from "typescript"

import { DATA_URL_PROBLEM } from "../apps/web/src/site/data-urls.ts"
import { TEST_SEO_SENTINEL } from "../apps/web/src/site/seo-origin.ts"
import { SOURCE_MAP_PROBLEM } from "../apps/web/src/site/source-maps.ts"
import {
  escapedTexts,
  isReadInMaps,
  looseTexts,
  plantedTexts,
  SPELLED,
  spelledTexts,
  styledTexts,
  textsBesideNul,
  WORD,
  wordTexts,
  writtenTexts,
} from "../apps/web/src/test/planted.ts"
import { inventedSeo } from "../apps/web/src/test/seo.ts"

const ROOT = resolve(import.meta.dirname, "..")
const SITE = "apps/web/src/site"
const PAGE_TEXTS = "scripts/page-texts.mts"
const TEXT_READINGS = "apps/web/src/content/text-readings.ts"
const WEB_BUILD = "infra/docker/test/helpers/web-build.mts"

/** Where the readings are: a function and what it calls to read, besides each `yield`, or a list with one in each item. */
type Reader = { file: string; inside: string } & ({ calls: readonly string[] } | { isList: true })
const READERS: readonly Reader[] = [
  {
    file: `${SITE}/seo-final.ts`,
    inside: "finalSeoCheck",
    calls: [
      ...["checkBytes", "checkText", "checkData", "checkSource", "checkMap", "checkDecoded"],
      ...["checkInlineMaps", "visit", "scanFile", "scanPage", "found.add"],
      ...["maps.inline", "maps.serialized"],
    ],
  },
  {
    file: `${SITE}/seo-assets.ts`,
    inside: "seoAssetsIn",
    calls: [
      ...["add", "checkBytes", "checkText", "checkUrls", "checkSource", "checkFileUrls"],
      ...["found.add", "maps.inline", "maps.serialized", "maps.map"],
    ],
  },
  {
    file: `${SITE}/source-maps.ts`,
    inside: "inspectSourceMaps",
    calls: [
      ...["check", "checkedInlineMap", "checkMapText", "visitInline", "serialized"],
      ...["sourceText", "metadata", "map"],
    ],
  },
  { file: `${SITE}/source-maps.ts`, inside: "inlineMapsIn", calls: ["urls.push", "residues.push"] },
  { file: `${SITE}/html.ts`, inside: "htmlSearchValues", calls: ["pieces.push", "pending.push"] },
  { file: `${SITE}/data-urls.ts`, inside: "dataUrlsIn", calls: [] },
  { file: `${SITE}/data-urls.ts`, inside: "styledUrlsIn", calls: [] },
  { file: `${SITE}/data-urls.ts`, inside: "unescapedUrlsIn", calls: [] },
  { file: `${SITE}/data-urls.ts`, inside: "styleCarriersIn", calls: ["add"] },
  { file: `${SITE}/data-urls.ts`, inside: "urlsIn", calls: ["add", "styled.push", "urls.push"] },
  { file: `${SITE}/data-urls.ts`, inside: "urlsOf", calls: ["addFrom", "urls.push"] },
  { file: `${SITE}/data-urls.ts`, inside: "noteShown", calls: ["inner.push"] },
  { file: `${SITE}/data-urls.ts`, inside: "inspectDataUrls", calls: ["decoded.push"] },
  { file: `${SITE}/data-urls.ts`, inside: "STYLE_READINGS", isList: true },
  { file: TEXT_READINGS, inside: "readings", calls: ["found.add"] },
  { file: TEXT_READINGS, inside: "NESTED", isList: true },
  { file: PAGE_TEXTS, inside: "placesInValues", calls: ["note", "readExplicit", "maps.inline"] },
  { file: PAGE_TEXTS, inside: "placesInValues", calls: ["finish", "withMapsRead", "found.add"] },
  { file: WEB_BUILD, inside: "htmlTextPlaces", calls: [] },
]

/** The readings that find nothing by themselves, by their place and their code. Each one needs its reason. */
const REDUNDANT: Readonly<Record<string, string>> = {
  [`${SITE}/html.ts htmlSearchValues: yield { text: value, shownBy: page, urlContext: "text" } (2)`]:
    "The parser always gives a page its html element, and the end of an element already closes the last text.",
  [`${SITE}/data-urls.ts urlsOf: urls.push({ original: text.slice(fragment, end), readings: [], start: fragment, end })`]:
    "It has no readings: it only keeps the fragment of a URL out of the search of loose Base64.",
  [`${SITE}/data-urls.ts noteShown: inner.push(url)`]:
    "The same URL is read in the value of its attribute. This one only makes both a single place for the ceiling.",
}

/** What gives the next step its work: without it the check does not go on, so no text can pass. */
const STOPS: readonly string[] = [`${PAGE_TEXTS} placesInValues: withMapsRead(file, one)`]

type Mutant = { name: string; file: string; start: number; end: number; rest: string }

const nameOf = (call: ts.Node): string | undefined => {
  if (!ts.isCallExpression(call)) return undefined
  const { expression } = call
  return ts.isCallExpression(expression) ? nameOf(expression) : expression.getText()
}

/** The readings of a function, in the order of its code: a call or a `yield` that is a whole statement or a whole body. */
const readingsOf = (reader: Reader): Mutant[] => {
  const { file, inside } = reader
  const calls = "calls" in reader ? reader.calls : []
  const text = readFileSync(join(ROOT, file), "utf8")
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: Mutant[] = []
  const isReading = (node: ts.Node): boolean =>
    ts.isYieldExpression(node) || calls.includes(nameOf(node) ?? "")
  const take = (node: ts.Node, rest: string, [start, end] = [node.getStart(), node.getEnd()]) => {
    const code = node.getText().replaceAll(/\s+/g, " ")
    found.push({ name: `${file} ${inside}: ${code}`, file, start, end, rest })
  }
  const visit = (node: ts.Node): void => {
    if ("isList" in reader && ts.isArrayLiteralExpression(node)) {
      const { elements } = node
      // With its comma, or the list would have a hole.
      for (const [index, item] of elements.entries()) {
        take(item, "", [item.pos, elements[index + 1]?.pos ?? elements.end])
      }
      return
    }
    if (ts.isExpressionStatement(node) && isReading(node.expression)) take(node, ";")
    else if (ts.isArrowFunction(node) && isReading(node.body)) take(node.body, "undefined")
    ts.forEachChild(node, visit)
  }
  const own = source.statements.flatMap((statement): readonly ts.Node[] => {
    if (ts.isFunctionDeclaration(statement)) {
      return statement.name?.text === inside ? [statement] : []
    }
    if (!ts.isVariableStatement(statement)) return []
    return statement.declarationList.declarations.filter(({ name }) => name.getText() === inside)
  })
  assert.equal(own.length, 1, `${file} has one ${inside}`)
  for (const node of own) visit(node)
  assert.ok(found.length > 0, `${file} ${inside} reads nothing`)
  return found
}

// The same code twice in a function is told by its turn.
const numbered = (mutants: readonly Mutant[]): Mutant[] => {
  const turns = new Map<string, number>()
  return mutants.map((mutant) => {
    const turn = (turns.get(mutant.name) ?? 0) + 1
    turns.set(mutant.name, turn)
    return turn === 1 ? mutant : { ...mutant, name: `${mutant.name} (${turn})` }
  })
}
const MUTANTS = numbered(READERS.flatMap(readingsOf))

// Each graph of modules has its own query, which goes from a module to the ones of the repository that it imports.
const QUERY = /\?mutant=(\d+)$/
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    const [query] = QUERY.exec(context.parentURL ?? "") ?? []
    const isOwn = resolved.url.startsWith("file:") && !resolved.url.includes("/node_modules/")
    return query && isOwn ? { ...resolved, url: resolved.url + query } : resolved
  },
  load(url, context, next) {
    const loaded = next(url, context)
    const mutant = MUTANTS[Number(QUERY.exec(url)?.[1] ?? MUTANTS.length)]
    if (!mutant || fileURLToPath(url.replace(QUERY, "")) !== join(ROOT, mutant.file)) return loaded
    const text = readFileSync(join(ROOT, mutant.file), "utf8")
    return { ...loaded, source: text.slice(0, mutant.start) + mutant.rest + text.slice(mutant.end) }
  },
})
after(() => hooks.deregister())

type Final = typeof import("../apps/web/src/site/seo-final.ts")
type Assets = typeof import("../apps/web/src/site/seo-assets.ts")
type Images = typeof import("../infra/docker/test/helpers/web-build.mts")
type Words = typeof import("./page-texts.mts")
type Matches = typeof import("../apps/web/src/content/text-matches.ts")
type Readers = Final & Assets & Images & Words & Matches

/** The readers of the repository, without one reading when `index` is the one of a mutant. */
const readersOf = async (index: number): Promise<Readers> => {
  const load = async (file: string): Promise<object> =>
    (await import(`${pathToFileURL(join(ROOT, file)).href}?mutant=${index}`)) as object
  const files = [
    ...[`${SITE}/seo-final.ts`, `${SITE}/seo-assets.ts`, WEB_BUILD, PAGE_TEXTS],
    "apps/web/src/content/text-matches.ts",
  ]
  return Object.assign({}, ...(await Promise.all(files.map(load)))) as Readers
}

type Planted = ReturnType<typeof plantedTexts>[number]
type Digests = Parameters<Final["finalSeoCheck"]>[0]["digests"]
type Proof = { name: string; isFound: (readers: Readers) => boolean }

const own = inventedSeo("own")
const withTitle = (title: string): typeof own => ({
  ...own,
  en: { locale: "en", home: { ...own.en.home, title } },
})

const asset = (source: string, fileName: string, originalFileNames: readonly string[] = []) =>
  ({ type: "asset", fileName, originalFileNames, source }) as const
type Bundle = Parameters<Assets["seoAssetsIn"]>

const inBundle = (
  name: string,
  files: Bundle[2],
  { environment = "client", digests = [] as Digests, reads = [] as string[], texts = own } = {}
): Proof => ({
  name: `${name}, by the check of the bundles`,
  isFound: ({ seoAssetsIn }) =>
    seoAssetsIn("/app", environment, files, digests, reads, texts).includes("en"),
})

type Texts = typeof own
/** What only says that the check is not safe. The build stops with it too, but nothing was read. */
const UNSAFE: readonly string[] = [SOURCE_MAP_PROBLEM, DATA_URL_PROBLEM]

const byFinal = (planted: readonly Planted[], texts: Texts, digests: Digests = []): Proof[] =>
  planted.map(({ name, kind, text }) => ({
    name: `${name}, by the last check of the build`,
    isFound: ({ finalSeoCheck }) =>
      finalSeoCheck({
        ...{ site: "https://example.com", texts, digests, common: [], notFoundTitles: [] },
      })
        .artifactProblems(Buffer.from(text), kind === "html" ? { kind } : { kind })
        .some((problem) => !UNSAFE.includes(problem)),
  }))

// This check searches texts only in maps, and opens the ones of their own files only by their fields. The last one,
// which reads every file, has the others.
const byBundle = (planted: readonly Planted[], texts: Texts, digests: Digests = []): Proof[] =>
  planted
    .filter(({ name, kind }) =>
      kind === "map" ? isReadInMaps(name) : kind === "file" && name.includes("of a map")
    )
    .map(({ name, kind, text }) =>
      inBundle(name, [asset(text, kind === "map" ? "a.js.map" : "a.js")], { texts, digests })
    )

// It has no digests: it searches the texts.
const byImages = (planted: readonly Planted[], texts: Texts): Proof[] =>
  planted.map(({ name, kind, text }) => ({
    name: `${name}, by the reader of the images`,
    isFound: ({ htmlTextPlaces, placesIn, seoTexts, soughtOf, MARKS, withWholeValues }) => {
      const seo = seoTexts({ source: "site", seo: texts })
      const sought = withWholeValues(soughtOf([...seo, ...MARKS], []).sought, seo, [])
      return (kind === "html" ? htmlTextPlaces : placesIn)(text, sought).some(
        (place) => !UNSAFE.includes(place)
      )
    },
  }))

/** A planted text has to be found by each of the three readers that could have it. */
const byAll = (planted: readonly Planted[], texts: Texts): Proof[] => [
  ...byFinal(planted, texts),
  ...byBundle(planted, texts),
  ...byImages(planted, texts),
]

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
// A whole file of SEO is known by its bytes, whatever it says.
const WHOLE = JSON.stringify({ locale: "en", words: "it' /* note */) /* rest" })
const DIGESTS = [{ en: sha256(WHOLE), "pt-BR": sha256("another") }]
const jsonUrl = `data:application/json;base64,${Buffer.from(WHOLE).toString("base64")}`
const mapWith = (source: string) => ({
  ...{ version: 3, sources: [], names: [], mappings: "" },
  sourcesContent: [source],
})
const NAMED_MAP = JSON.stringify({ ...mapWith("a()"), names: [`f("${jsonUrl}")`] })
const chunk = (code: string) => ({ type: "chunk", code }) as const

const WHOLES: readonly Planted[] = [
  ...plantedTexts(WHOLE).filter(
    ({ name }) => name.startsWith("a data URL in") || isReadInMaps(name)
  ),
  ...styledTexts(WHOLE),
  { name: "a whole file", kind: "file", text: WHOLE },
  {
    name: "a whole file in the place of a map",
    kind: "file",
    text: `a()\n//# sourceMappingURL=${jsonUrl}\n`,
  },
]
// The build stops at the map that cannot be read, and still says what the next one has.
const directive = (map: string) => `//# sourceMappingURL=data:application/json,${map}`
const inner = `a() ${directive(`%7B%7D#${encodeURIComponent(SPELLED)}`)}`
const AFTER_BROKEN: readonly Planted[] = [
  {
    name: "the fragment of the URL of a map in a data URL, beside a broken map",
    kind: "file",
    text: `f("data:text/plain;base64,${Buffer.from(inner).toString("base64")}") ${directive("%7B")}`,
  },
]

const PROOFS: readonly Proof[] = [
  ...byAll(plantedTexts(`${TEST_SEO_SENTINEL}en-title`), own),
  ...byAll(spelledTexts(), withTitle(SPELLED)),
  ...byAll(escapedTexts(), withTitle(SPELLED)),
  ...byAll(wordTexts(), withTitle(WORD)),
  ...[...writtenTexts(), ...textsBesideNul()].flatMap(({ said, planted }) =>
    byAll([planted], withTitle(said))
  ),
  ...byImages(looseTexts(), withTitle(SPELLED)),
  ...byFinal(AFTER_BROKEN, withTitle(SPELLED)),
  // Only the places that keep all its bytes.
  ...byFinal(WHOLES, own, DIGESTS),
  ...byBundle(WHOLES, own, DIGESTS),
  inBundle("a file that was read", [], { reads: ["/app/seo/en.json"] }),
  inBundle("the name of its file", [asset("a", "a.json", ["seo/en.json"])]),
  inBundle("a whole file in a URL", [chunk(`f("${jsonUrl}")`)], { digests: DIGESTS }),
  inBundle("a whole file that is delivered", [asset(WHOLE, "a.json")], { digests: DIGESTS }),
  inBundle("a whole file in the name of a map", [asset(NAMED_MAP, "a.js.map")], {
    digests: DIGESTS,
  }),
  inBundle("the map of a script", [{ ...chunk("a()"), map: mapWith(WHOLE) }], { digests: DIGESTS }),
  inBundle("a module of a worker", [{ ...chunk("a()"), moduleIds: ["/app/seo/en.json?raw"] }], {
    environment: "worker",
  }),
]

describe("the readings of the check of the SEO texts (CA-48)", () => {
  it("find every planted text while none of them is missing", async () => {
    const readers = await readersOf(MUTANTS.length)
    const missed = PROOFS.filter(({ isFound }) => !isFound(readers)).map(({ name }) => name)
    assert.deepEqual(missed, [])
  })

  it("are all needed: without any of them, a planted text passes unseen", async () => {
    const survived: string[] = []
    const stopped = new Set<string>()
    // The proof that told the last one is likely to tell the next one.
    const proofs = [...PROOFS]
    for (const [index, { name }] of MUTANTS.entries()) {
      const readers = await readersOf(index)
      const at = proofs.findIndex(({ isFound }) => {
        try {
          return !isFound(readers)
        } catch {
          // The check stops with another error, which a build would show.
          stopped.add(name)
          return true
        }
      })
      if (at === -1) survived.push(name)
      else proofs.unshift(...proofs.splice(at, 1))
    }
    assert.deepEqual(survived, Object.keys(REDUNDANT))
    assert.deepEqual([...stopped], STOPS)
  })
})
