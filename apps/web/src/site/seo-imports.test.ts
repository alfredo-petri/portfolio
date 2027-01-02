import { dirname, resolve } from "node:path"

import { expect, it } from "vitest"

import { seoImports } from "./seo-imports.ts"

const FOLDER = "/app/apps/web/seo/"
const CONSUMER = "/app/apps/web/src/site/seo-files.ts"
const EN = "../../seo/en.json?raw"
const PT = "../../seo/pt-BR.json?raw"
const imports = (en: string, pt = PT) =>
  `import en from ${JSON.stringify(en)}\nimport portuguese from ${JSON.stringify(pt)}\n`

const check = async (
  code: string,
  resolveId = (source: string) => ({ id: resolve(dirname(CONSUMER), source) }),
  changeCode = (transformed: string) => transformed
) => {
  const plugin = seoImports(FOLDER)
  const transformed = await plugin.transform.handler.call(
    { environment: { name: "prerender" }, resolve: async (source) => resolveId(source) },
    code,
    CONSUMER
  )
  const environment = { name: "prerender" }
  const linked = changeCode(transformed?.code ?? "")
  for (const locale of ["en", "pt-BR"]) {
    const request = `virtual:portfolio-seo-import:${locale}`
    if (linked.includes(request)) {
      plugin.resolveId.handler.call({ environment }, request, CONSUMER)
    }
  }
  plugin.moduleParsed.call(
    { environment },
    {
      id: CONSUMER,
      code: linked,
      // Both canonical IDs are still present, including in the bypass cases.
      importedIds: [EN, PT].map((source) => resolve(dirname(CONSUMER), source)),
    }
  )
  return plugin.buildApp.handler
}

it("keeps the canonical imports and an alias that resolves to the same allowed file", async () => {
  expect(await check(imports(EN))).not.toThrow()
  expect(
    await check(imports("en-alias"), (source) => ({
      id: resolve(dirname(CONSUMER), source === "en-alias" ? EN : source),
    }))
  ).not.toThrow()
})

it.each([
  ["the other language", imports(PT, EN), "en.json, pt-BR.json"],
  ["a missing import", `import portuguese from "${PT}"\nimport "${EN}"`, "en.json"],
  ["a different query", imports(`${EN}&inline`), "en.json"],
  ["the canonical test file", imports("../../test/seo/en.json?raw"), "en.json"],
  [
    "an unrelated file plus the canonical import",
    imports("./other.json?raw") + `import "${EN}"`,
    "en.json",
  ],
])("refuses %s at the SEO consumer", async (_case, code, names) => {
  expect(await check(code)).toThrow(
    `SEO texts were imported from another place or in another way: ${names}`
  )
})

it("checks the resolved identity even for the canonical request", async () => {
  const finish = await check(imports(EN), (source) => ({
    id: resolve(dirname(CONSUMER), source === EN ? "./other.json?raw" : source),
  }))
  expect(finish).toThrow("SEO texts were imported from another place or in another way: en.json")
})

it("rejects a rewritten binding with the canonical dependencies still in the graph", async () => {
  const finish = await check(
    imports(EN),
    (source) => ({ id: resolve(dirname(CONSUMER), source) }),
    (code) => code.replace("virtual:portfolio-seo-import:en", "./other.json?raw")
  )
  expect(finish).toThrow("SEO texts were imported from another place or in another way: en.json")
})
