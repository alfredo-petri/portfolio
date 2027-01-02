// The names of the tests go to the reports, to the summary of the CI and to the inventory, which is kept for the
// next runs. None may have a text of the pages (Spec 005, CA-48): not as it is written, and not from a value
// that a test reads of the content.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import * as ts from "typescript"

import {
  commonTexts,
  contentTexts,
  placesIn,
  readOrigin,
  seoTexts,
  type Sought,
  soughtOf,
} from "../infra/docker/test/helpers/web-texts.mts"

const ROOT = resolve(import.meta.dirname, "..")
// Every file that may name a test, read of the tree: suite-projects.mts asks Git when it is loaded.
const testFiles = (folder: string): string[] =>
  readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`
    if (entry.isDirectory()) {
      return /^(?:node_modules|dist|test-results|\..*)$/.test(entry.name) ? [] : testFiles(path)
    }
    return /\.(?:test|spec)\.m?tsx?$/.test(entry.name) ? [path] : []
  })

// Where the texts of the pages come from: their files, and the functions that read them.
const SOURCES = /(?:^|\/)seo-files(?:\.ts)?$|(?:^|\/)(?:test\/)?(?:seo|content)\/[\w-]+\.json/
const READERS = ["readOrigin", "openSeoFiles", "readSeo", "testContentFiles", "readTestContent"]

const partsOf = (node: ts.Node): ts.Node[] => {
  const found: ts.Node[] = [node]
  ts.forEachChild(node, (child) => {
    found.push(...partsOf(child))
  })
  return found
}

// A file by itself, with the names that it declares: what it imports is only known by the name of its module.
const readFile = (path: string, source: string) => {
  const kind = path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === path ? file : undefined),
    getDefaultLibFileName: () => "",
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === path,
    readFile: () => undefined,
  }
  const options = { noResolve: true, noLib: true, allowImportingTsExtensions: true, noEmit: true }
  const checker = ts.createProgram([path], options, host).getTypeChecker()
  const symbolsIn = (node: ts.Node): ts.Symbol[] =>
    partsOf(node).flatMap((part) => {
      const symbol = ts.isIdentifier(part) ? checker.getSymbolAtLocation(part) : undefined
      return symbol ? [symbol] : []
    })
  return { file, symbolsIn }
}

// Whether something has a value of the content: imported of it, read of it, or taken from another one.
const contentIn = ({ file, symbolsIn }: ReturnType<typeof readFile>) => {
  const known = new Set<ts.Symbol>()
  const nodes = partsOf(file)
  const has = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    (symbolsIn(node).some((symbol) => known.has(symbol)) ||
      partsOf(node).some(
        (part) =>
          (ts.isIdentifier(part) && READERS.includes(part.text)) ||
          (ts.isStringLiteralLike(part) && SOURCES.test(part.text))
      ))
  const learn = (node: ts.Node): void => {
    for (const symbol of symbolsIn(node)) known.add(symbol)
  }
  for (let before = -1; before !== known.size; ) {
    before = known.size
    for (const node of nodes) {
      if (ts.isImportDeclaration(node) && node.importClause && has(node.moduleSpecifier)) {
        learn(node.importClause)
      } else if (ts.isVariableDeclaration(node) && has(node.initializer)) learn(node.name)
      else if (ts.isForOfStatement(node) && has(node.expression)) learn(node.initializer)
      else if (ts.isCallExpression(node) && has(node.expression)) {
        for (const argument of node.arguments) {
          if (ts.isArrowFunction(argument)) for (const { name } of argument.parameters) learn(name)
        }
      }
    }
  }
  return has
}

// What a table gives to a name: the first columns, one for each `%s`, or the properties that it asks for.
const shownOf = (table: ts.Node, title: ts.Node): ts.Node[] => {
  if (!ts.isArrayLiteralExpression(table) || !ts.isStringLiteralLike(title)) return [table]
  const columns = title.text.match(/%[sdifjoOp]/g)?.length ?? 0
  const asked = [...title.text.matchAll(/\$(\w+)/g)].map(([, name]) => name)
  return table.elements.flatMap((row): ts.Node[] => {
    if (ts.isArrayLiteralExpression(row)) return row.elements.slice(0, columns)
    if (!ts.isObjectLiteralExpression(row)) return [row]
    return row.properties.filter(({ name }) => asked.includes(name?.getText() ?? ""))
  })
}

// The lines of a test file whose name has a text of the pages, or a value that could be one.
const editorialTitles = (path: string, source: string, sought: readonly Sought[]): number[] => {
  const read = readFile(path, source)
  const has = contentIn(read)
  return partsOf(read.file).flatMap((node) => {
    if (!ts.isCallExpression(node) || node.arguments.length < 2) return []
    // `describe`, `it.each(table)`, `test.describe.serial`: what is before the name counts as well.
    let called: ts.Node = node.expression
    const tables: ts.Node[] = []
    while (ts.isPropertyAccessExpression(called) || ts.isCallExpression(called)) {
      if (ts.isCallExpression(called)) tables.push(...called.arguments)
      called = called.expression
    }
    const [title] = node.arguments
    if (!title || !ts.isIdentifier(called) || !["describe", "it", "test"].includes(called.text)) {
      return []
    }
    const isWrong = [title, ...tables.flatMap((table) => shownOf(table, title))].some(
      (part) => has(part) || placesIn(part.getText(), sought).length > 0
    )
    return isWrong ? [read.file.getLineAndCharacterOfPosition(title.getStart()).line + 1] : []
  })
}

describe("names of the tests (CA-48)", () => {
  const own = [{ place: "site SEO en title", key: "title", text: "Invented title of a page" }]

  it("would be told by their line when they have a text of the pages", () => {
    const { sought } = soughtOf(own, [])
    const linesOf = (source: string, path = "a.spec.ts") => editorialTitles(path, source, sought)
    for (const good of [
      'it("shows the title of its language", () => { expect(title).toBe("Invented title of a page") })',
      "for (const theme of THEMES) test(`home in the ${theme} theme`, () => {})",
      'it.each(["a", "b"])("takes %s", () => {})',
      'import en from "../seo/en.json"\nit("is its own", () => { expect(en.home.title).toBe("") })',
      'log("Invented title of a page", 1)',
      'const title = "x"\nit(title, () => {})',
      // The same name in another place, and a column that the name does not show.
      'const a = () => { const name = readSeo(files) }\nconst b = () => { const name = "x"; it(name, f) }',
      'it.each([["a", readSeo(files)], ["b", "Invented title of a page"]])("takes %s", () => {})',
      'it.each([{ id: "a", title: "Invented title of a page" }])("takes $id", () => {})',
    ]) {
      assert.deepEqual(linesOf(good), [], good)
    }
    for (const wrong of [
      'it("shows Invented title of a page", () => {})',
      'test.describe("Invented title of a page", () => {})',
      "it(`shows Invented title of a page in ${theme}`, () => {})",
      'it("shows Invented \\u0074itle of a page", () => {})',
      'it.each(["Invented title of a page"])("shows %s", () => {})',
      'test.describe.serial("a", () => { it("Invented title of a page", () => {}) })',
      'it.each([["a", "Invented title of a page"]])("takes %s and %s", () => {})',
      'it.each([{ title: "Invented title of a page" }])("takes $title", () => {})',
      'import en from "../seo/en.json"\nit(en.home.title, () => {})',
      'import { seo } from "@/site/seo-files"\nit(`shows ${seo.en.home.title}`, () => {})',
      "const { en: { home } } = readSeo(files)\nconst name = home.title\nit(`shows ${name}`, () => {})",
      'const text = readFileSync("apps/web/content/profile.json")\nit(`${text}`, () => {})',
      'for (const [locale, page] of Object.entries(readOrigin(root, "site").seo)) it(page.title, f)',
      'readOrigin(root, "site").content.projects.forEach((item) => it(item.id, () => {}))',
      'const all = Object.values(readSeo(files))\nit.each(all)("shows %s", () => {})',
    ]) {
      const last = wrong.split("\n").length
      assert.deepEqual(linesOf(wrong), [last], wrong)
    }
    assert.deepEqual(linesOf('it("Invented title of a page", () => <p />)', "a.test.tsx"), [1])
  })

  it("would be told by a short sentence of a page too, and not by one of its words", () => {
    const heading = { place: "site SEO en heading", key: "heading", text: "Rá Ix" }
    const { sought } = soughtOf([heading], [])
    const source = 'it("shows Rá Ix", f)\nit("shows Rá", f)\nit("shows DeRá Ixion", f)'
    assert.deepEqual(editorialTitles("a.spec.ts", source, sought), [1])
  })

  it("have none of the texts of the site or of the invented content, in every project", () => {
    const common = commonTexts(ROOT)
    const sought = (["site", "test"] as const).flatMap((source) => {
      const origin = readOrigin(ROOT, source)
      return soughtOf([...seoTexts(origin), ...contentTexts(origin)], common).sought
    })
    assert.ok(sought.length > 12)
    const files = ["apps", "packages", "infra", "scripts"].flatMap(testFiles)
    for (const folder of [
      "apps/web/e2e/",
      "apps/web/e2e-content/",
      "apps/web/src/",
      "infra/docker/",
    ]) {
      assert.ok(
        files.some((file) => file.startsWith(folder)),
        folder
      )
    }
    // Only the file and the line: a failure here may not say the name either.
    const wrong = files.flatMap((file) =>
      editorialTitles(file, readFileSync(join(ROOT, file), "utf8"), sought).map(
        (line) => `${file}:${line}`
      )
    )
    assert.deepEqual(wrong, [])
  })
})
