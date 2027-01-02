import { dirname, resolve } from "node:path"

import { describe, expect, it } from "vitest"

import { seoImports } from "../site/seo-imports.ts"
import { contentImports } from "./raw-imports.ts"

const ROOT = "/app/apps/web"
const FOLDER = `${ROOT}/content/`
const CONSUMER = `${ROOT}/src/content/index.ts`
const FILES = ["profile", "experience", "projects", "site"] as const
const original = (name: (typeof FILES)[number]) => `../../content/${name}.json?raw`
const imports = FILES.map((file) => `import ${file} from "${original(file)}"`).join("\n")
const resolveFromConsumer = (source: string) => resolve(dirname(CONSUMER), source)
const canonical = FILES.map((file) => resolveFromConsumer(original(file)))
const request = (file: string) => `virtual:portfolio-content-import:${file}`
const context = (name: string) => ({ environment: { name } })

const link = async (
  plugin: ReturnType<typeof contentImports>,
  name: string,
  code = imports,
  {
    ids = canonical,
    change = (source: string) => source,
    resolveId = (source: string) => ({ id: resolveFromConsumer(source), external: false }),
    bypass = "",
  } = {}
) => {
  const environment = context(name)
  const transformed = await plugin.transform.handler.call(
    { ...environment, resolve: async (source) => resolveId(source) },
    code,
    CONSUMER
  )
  const linked = change(transformed?.code ?? "")
  for (const file of FILES) {
    if (linked.includes(request(file)) && file !== bypass) {
      expect(plugin.resolveId.handler.call(environment, request(file), CONSUMER)).toBe(
        resolveFromConsumer(original(file))
      )
    }
  }
  plugin.moduleParsed.call(environment, { id: CONSUMER, code: linked, importedIds: ids })
}

const expectClosed = (plugin: ReturnType<typeof contentImports>, names: string) => {
  let failure: unknown
  try {
    plugin.buildApp.handler()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({
    message: `The content was imported from another place or in another way: ${names}`,
    stack: "",
  })
  expect(failure).not.toHaveProperty("cause")
}

describe("identity of the content imports at their consumer", () => {
  it("keeps the four bindings in prerender, SSR and client, and ignores other importers", async () => {
    const plugin = contentImports(FOLDER)
    for (const name of ["prerender", "ssr", "client"]) {
      await link(plugin, name)
    }
    const environment = context("client")
    const elsewhere = `${ROOT}/src/demo/example.ts`
    const resolve = async () => {
      throw new Error("the identity check does not resolve imports in another module")
    }
    expect(
      await plugin.transform.handler.call(
        { ...environment, resolve },
        'import site from "./content/site.json"',
        elsewhere
      )
    ).toBeUndefined()
    expect(plugin.resolveId.handler.call(environment, request("site"), elsewhere)).toBeUndefined()
    expect(plugin.buildApp.handler).not.toThrow()
  })

  it.each(FILES)(
    "refuses a copy used for %s even with the original present as a side effect",
    async (file) => {
      const copy = `../demo/content/${file}.json?raw`
      const plugin = contentImports(FOLDER)
      const code = imports.replace(original(file), copy) + `\nimport "${original(file)}"`
      const importedIds = [...canonical, resolveFromConsumer(copy)]
      await link(plugin, "prerender", code, { ids: importedIds })
      expectClosed(plugin, `${file}.json`)
    }
  )

  it("aggregates a missing binding, a different query, a fixture and an external resolution", async () => {
    const plugin = contentImports(FOLDER)
    const code = imports
      .replace(`import profile from "${original("profile")}"`, `import "${original("profile")}"`)
      .replace(original("experience"), `${original("experience")}&probe`)
      .replace(original("projects"), "../../test/content/projects.json?raw")
    await link(plugin, "prerender", code, {
      resolveId: (source) => ({
        id: resolveFromConsumer(source),
        external: source === original("site"),
      }),
    })
    expectClosed(plugin, "profile.json, experience.json, projects.json, site.json")
  })

  it("checks each environment's final binding and resolution, even after a clean prerender", async () => {
    const plugin = contentImports(FOLDER)
    await link(plugin, "prerender")
    await link(plugin, "ssr", imports, {
      change: (code) => code.replace(request("profile"), "../demo/content/profile.json?raw"),
      ids: canonical.filter((id) => id !== resolveFromConsumer(original("experience"))),
    })
    await link(plugin, "client", imports, {
      ids: [...canonical, `${ROOT}/src/demo/content/site.json?raw`],
      bypass: "site",
    })
    expectClosed(plugin, "profile.json, experience.json, site.json")
    const otherConfiguration = contentImports(FOLDER)
    await link(otherConfiguration, "prerender")
    expect(otherConfiguration.buildApp.handler).not.toThrow()
  })

  it("keeps the content and SEO virtual modules separate", () => {
    const content = contentImports(FOLDER)
    const seo = seoImports(`${ROOT}/seo/`)
    const environment = context("prerender")
    const refused = "virtual:portfolio-content-import-refused"
    const empty = content.resolveId.handler.call(environment, refused, CONSUMER)
    expect(empty).toBe("\0portfolio-content-import-refused")
    expect(content.load(empty ?? "")?.code).toBe('export default ""')
    expect(seo.load(empty ?? "")).toBeUndefined()
    expect(
      content.resolveId.handler.call(environment, "virtual:portfolio-seo-import-refused", CONSUMER)
    ).toBeUndefined()
  })
})
