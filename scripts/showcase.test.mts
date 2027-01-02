import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { runInNewContext } from "node:vm"

import {
  createContent,
  PAGES,
  projectOf,
  routeOf,
  type Content,
  type Locale,
  type PageId,
} from "./showcase-fixture.mts"

interface Element {
  name: string
  attributes: Map<string, string>
  /** Raw body of `script`, `style` and `title`; text of the other elements stays in the tokens. */
  body: string
}

type Token = { kind: "open"; element: Element } | { kind: "close" | "text"; value: string }

interface Output {
  files: string[]
  read: (file: string) => string
  bytes: (file: string) => Buffer
}

const root = resolve(import.meta.dirname, "..")
const VERSION = "9.8.7+showcase-test"
const SPECIAL = `& <R> "quoted" 'single'`
const PROBE = `</script><script data-probe="1">0</script><img data-probe="2" src="x"> & "'`

const fileOf = (route: string): string => `${route}/index.html`.replace(/^\/+/, "")
const codeOf = ({ id, locale }: { id: PageId; locale: Locale }): string => `${id}/${locale}`

type BuildShowcase = (
  outDir: string,
  data: Content,
  options: { version: string; preview: boolean }
) => unknown

// The failures carry only these codes, never the generated HTML.
const check = (condition: boolean, code: string): void => assert.ok(condition, code)

const quietly = <T,>(code: string, run: () => T): T => {
  try {
    return run()
  } catch {
    throw new Error(code)
  }
}

// The URL keeps the untyped .mjs out of the type-check without declaring it here.
const loadBuild = async (from = root): Promise<BuildShowcase> => {
  try {
    const module = await import(pathToFileURL(join(from, "showcase/build.mjs")).href)
    return module.buildShowcase
  } catch {
    throw new Error("build-module-unavailable")
  }
}

const withShowcase = async (
  data: Content,
  preview: boolean,
  inspect: (output: Output) => void
): Promise<void> => {
  const buildShowcase = await loadBuild()
  check(typeof buildShowcase === "function", "build-export-missing")
  const outDir = mkdtempSync(join(tmpdir(), "portfolio-showcase-"))
  try {
    quietly("build-threw", () => buildShowcase(outDir, data, { version: VERSION, preview }))
    const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(outDir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    inspect({
      files,
      read: (file) =>
        quietly(`file-missing: ${file}`, () => readFileSync(join(outDir, file), "utf8")),
      bytes: (file) => quietly(`file-missing: ${file}`, () => readFileSync(join(outDir, file))),
    })
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

const decode = (value: string): string =>
  value.replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (match, hex, decimal, name) => {
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16))
    if (decimal) return String.fromCodePoint(Number(decimal))
    return ENTITIES[String(name).toLowerCase()] ?? match
  })

/** Only letters and digits, so punctuation, line breaks and inline markup do not matter. */
const words = (value: string): string => ` ${value.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `

const parseAttributes = (source: string): Map<string, string> => {
  const attributes = new Map<string, string>()
  for (const match of source.matchAll(
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  )) {
    const name = match[1].toLowerCase()
    if (!attributes.has(name)) attributes.set(name, decode(match[2] ?? match[3] ?? match[4] ?? ""))
  }
  return attributes
}

/** Like the browser, a raw element ends at its first closing tag, whatever is around it. */
const tokenize = (html: string): Token[] => {
  const tokens: Token[] = []
  const tag = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi
  let position = 0
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    tokens.push({ kind: "text", value: html.slice(position, match.index) })
    position = tag.lastIndex
    if (!match[2]) continue
    const name = match[2].toLowerCase()
    if (match[1]) {
      tokens.push({ kind: "close", value: name })
      continue
    }
    const element: Element = { name, attributes: parseAttributes(match[3]), body: "" }
    if (["script", "style", "title"].includes(name)) {
      const rest = html.slice(position)
      const length = rest.search(new RegExp(`</${name}[\\s/>]`, "i"))
      element.body = length < 0 ? rest : rest.slice(0, length)
      position += element.body.length
      tag.lastIndex = position
    }
    tokens.push({ kind: "open", element })
  }
  tokens.push({ kind: "text", value: html.slice(position) })
  return tokens
}

const parse = (html: string) => {
  const tokens = tokenize(html)
  const elements = tokens.flatMap((token) => (token.kind === "open" ? [token.element] : []))
  const named = (name: string) => elements.filter((element) => element.name === name)
  const textOf = (part: Token[]) =>
    words(decode(part.map((token) => (token.kind === "text" ? token.value : " ")).join("")))
  /** Attributes and text of each element that has a closing tag and does not nest. */
  const withText = (name: string) =>
    tokens.flatMap((token, index) => {
      if (token.kind !== "open" || token.element.name !== name) return []
      const rest = tokens.slice(index)
      const end = rest.findIndex((other) => other.kind === "close" && other.value === name)
      return [{ attributes: token.element.attributes, text: textOf(rest.slice(0, end)) }]
    })
  const meta = (key: string) =>
    named("meta")
      .filter(({ attributes }) => (attributes.get("name") ?? attributes.get("property")) === key)
      .map(({ attributes }) => attributes.get("content") ?? "")
  const links = (rel: string) =>
    named("link").filter(({ attributes }) => attributes.get("rel")?.toLowerCase() === rel)
  const isJsonLd = ({ attributes }: Element) =>
    attributes.get("type")?.toLowerCase() === "application/ld+json"
  const canonicals = links("canonical").map(({ attributes }) => attributes.get("href") ?? "")
  return {
    elements,
    named,
    meta,
    links,
    text: textOf(tokens),
    headings: withText("h1").map(({ text }) => text),
    anchors: withText("a").map(({ attributes, text }) => ({
      href: attributes.get("href") ?? "",
      text,
    })),
    ids: elements.flatMap(({ attributes }) => attributes.get("id") ?? []),
    canonical:
      canonicals.length === 1 && URL.canParse(canonicals[0]) ? new URL(canonicals[0]) : undefined,
    jsonLd: named("script")
      .filter(isJsonLd)
      .map(
        ({ body }): Record<string, unknown> => quietly("json-ld-invalid", () => JSON.parse(body))
      ),
    code: named("script")
      .filter((script) => !isJsonLd(script))
      .map(({ body }) => body.trim()),
  }
}

const projectCardsOf = (document: ReturnType<typeof parse>): string[] =>
  document.elements
    .filter(
      ({ name, attributes }) =>
        name === "article" && (attributes.get("class")?.split(/\s+/).includes("card") ?? false)
    )
    .map(({ attributes }) => attributes.get("id") ?? "")

const headingOf = (data: Content, id: PageId, locale: Locale): string =>
  id === "home" ? data.profile[locale].headline : data.pages[id][locale].title

const textsOf = (data: Content, id: PageId, locale: Locale): string[] => {
  const { introduction, biography, specialties } = data.profile[locale]
  const { items } = data.pages.home[locale].experience
  const { copy, channelLabels } = data.pages.contact[locale]
  const texts: Record<PageId, string[]> = {
    home: [introduction, ...specialties, ...Object.values(items).map(({ label }) => label)],
    about: biography,
    experience: data.experience.map(({ text }) => text[locale].role),
    projects: data.projects.flatMap(({ text }) => {
      const localized = text[locale]
      return localized ? [localized.title] : []
    }),
    contact: [copy.heading, copy.body, ...Object.values(channelLabels)],
  }
  return texts[id]
}

const alternatesOf = (elements: Element[]): Map<string, string> =>
  new Map(
    elements
      .filter(({ attributes }) => attributes.has("hreflang"))
      .map(({ attributes }) => [
        attributes.get("hreflang")?.toLowerCase() ?? "",
        attributes.get("href") ?? "",
      ])
  )

/** Elements that take focus without `tabindex`, in the order Tab visits them. */
const focusablesOf = (document: ReturnType<typeof parse>): Element[] =>
  document.elements.filter(
    ({ name, attributes }) =>
      (name === "a" && attributes.has("href")) || ["button", "select", "input"].includes(name)
  )

type Blocked = "nothing" | "reads" | "writes" | "everything"

/** Runs the page script against the few browser features it uses. */
const runTheme = (
  code: string,
  { saved, dark, blocked = "nothing" }: { saved?: string; dark: boolean; blocked?: Blocked }
) => {
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const listen = (type: string, listener: (event: unknown) => void): void => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener])
  }
  const emit = (type: string, event: unknown = {}): void => {
    for (const listener of listeners.get(type) ?? []) listener(event)
  }
  const attributes = new Map<string, string>()
  const control = {
    id: "theme",
    setAttribute: (name: string, value: string) => attributes.set(name, value),
  }
  const store = new Map<string, string>(saved === undefined ? [] : [["theme", saved]])
  const writes: string[] = []
  const guard = (kind: "reads" | "writes"): void => {
    if (blocked === kind || blocked === "everything") throw new Error("storage-blocked")
  }
  const system = {
    matches: dark,
    addEventListener: (_type: string, listener: (event: unknown) => void) =>
      listen("system", listener),
  }
  const html: { dataset: Record<string, string>; style: Record<string, string> } = {
    dataset: {},
    style: {},
  }
  const frames: (() => void)[] = []
  let parsed = false
  runInNewContext(code, {
    document: {
      documentElement: html,
      getElementById: (id: string) => (parsed && id === control.id ? control : null),
      addEventListener: listen,
    },
    localStorage: {
      getItem: (key: string) => {
        guard("reads")
        return store.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        guard("writes")
        writes.push(`${key}=${value}`)
        store.set(key, value)
      },
      removeItem: (key: string) => {
        guard("writes")
        writes.push(`-${key}`)
        store.delete(key)
      },
    },
    matchMedia: () => system,
    addEventListener: listen,
    getComputedStyle: () => ({ opacity: "1" }),
    requestAnimationFrame: (frame: () => void) => frames.push(frame),
  })
  const beforeParsing = {
    scripted: html.dataset.scripted,
    theme: html.dataset.theme,
    scheme: html.style.colorScheme,
  }
  parsed = true
  emit("DOMContentLoaded")
  return {
    html,
    store,
    writes,
    beforeParsing,
    /** Saved theme on the page, color scheme and switch state. */
    state: () =>
      [html.dataset.theme ?? "none", html.style.colorScheme, attributes.get("aria-checked")].join(
        "/"
      ),
    press: () =>
      emit("click", {
        target: {
          closest: (selector: string) =>
            selector.split(/\s*,\s*/).includes("#theme") ? control : null,
        },
      }),
    changeSystem: (matches: boolean) => {
      system.matches = matches
      emit("system", { matches })
    },
    block: (kind: Blocked) => {
      blocked = kind
    },
    restore: () => emit("pageshow", { persisted: true }),
    nextFrame: () => {
      for (const frame of frames.splice(0)) frame()
    },
  }
}

const ASTRO_PAGE = "<!doctype html><title>An Astro page</title>"

/**
 * Runs the command of Vercel in a copy, over what Astro would have left, with these routes in the list. Gives how it
 * ended and every file that it left.
 */
const runOnVercel = (
  routes: readonly string[],
  environment: string | undefined,
  astro: readonly string[] = PAGES.map(({ route }) => route)
): { status: number | null; stderr: string; files: Map<string, string> } => {
  const copy = mkdtempSync(join(tmpdir(), "portfolio-showcase-vercel-"))
  const web = join(copy, "apps/web")
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    writeFileSync(join(copy, file), text)
  }
  try {
    for (const file of ["render.mjs", "scenes.mjs", "scenes", "style.css"]) {
      cpSync(join(root, "showcase", file), join(copy, "showcase", file), { recursive: true })
    }
    const source = readFileSync(join(root, "showcase/build.mjs"), "utf8")
    const list = /^export const ASTRO_ROUTES = \[[^\]]*\]$/m
    check(list.test(source), "list-missing")
    write(
      "showcase/build.mjs",
      source.replace(list, `export const ASTRO_ROUTES = ${JSON.stringify(routes)}`)
    )
    write("showcase/content.json", JSON.stringify(createContent(SPECIAL)))
    write("package.json", JSON.stringify({ version: "9.8.7" }))
    write("apps/web/package.json", "{}")
    symlinkSync(join(root, "apps/web/node_modules"), join(web, "node_modules"))
    write("apps/web/dist/sitemap-index.xml", "the index of Astro")
    for (const route of astro) write(`apps/web/dist/${fileOf(route)}`, ASTRO_PAGE)
    const env: NodeJS.ProcessEnv = { ...process.env, VERCEL_GIT_COMMIT_SHA: "4f2c9e1" }
    delete env.VERCEL_ENV
    if (environment !== undefined) env.VERCEL_ENV = environment
    const { status, stderr } = spawnSync(process.execPath, [join(copy, "showcase/build.mjs")], {
      env,
      encoding: "utf8",
    })
    const dist = join(web, "dist")
    const files = readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => [relative(dist, file).split(sep).join("/"), readFileSync(file, "latin1")])
    return { status, stderr, files: new Map(files as [string, string][]) }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

const themeScriptOf = (read: Output["read"]): string => parse(read(fileOf("/"))).code[0] ?? ""

describe("provisional static showcase", () => {
  it("writes the ten pages, the stylesheet and the sitemap", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ files, read }) => {
      check(files.filter((file) => file.endsWith(".html")).length === PAGES.length, "html-count")
      for (const { route } of PAGES) check(files.includes(fileOf(route)), `path: ${route}`)
      check(files.includes("sitemap-0.xml"), "sitemap-missing")
      check(read("showcase.css").trim() !== "", "stylesheet-empty")
    })
  })

  it("gives each page its language, heading, texts, stylesheet and version", async () => {
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = parse(read(fileOf(page.route)))
        const heading = words(headingOf(data, page.id, page.locale))
        check(document.named("html")[0]?.attributes.get("lang") === page.locale, `lang: ${code}`)
        check(document.headings.length === 1, `h1-count: ${code}`)
        check(document.headings[0] === heading, `h1-text: ${code}`)
        check(document.meta("version").join() === VERSION, `version: ${code}`)
        check(
          document
            .links("stylesheet")
            .some(({ attributes }) => attributes.get("href") === "/showcase.css"),
          `stylesheet: ${code}`
        )
        textsOf(data, page.id, page.locale).forEach((text, index) => {
          check(document.text.includes(words(text)), `text ${index + 1}: ${code}`)
        })
        const other = page.locale === "en" ? "pt-BR" : "en"
        textsOf(data, page.id, other).forEach((text, index) => {
          check(!document.text.includes(words(text)), `other-language ${index + 1}: ${code}`)
        })
      }
    })
  })

  it("describes each page with its own title, canonical and translations", async () => {
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      const origins = new Set<string>()
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = parse(read(fileOf(page.route)))
        const { title, description } = data.pages[page.id][page.locale].seo
        // An inline SVG may carry its own title.
        check(decode(document.named("title")[0]?.body ?? "").trim() === title, `title: ${code}`)
        check(document.meta("description").join() === description, `description: ${code}`)
        check(document.meta("og:title").join() === title, `og-title: ${code}`)
        check(document.meta("og:description").join() === description, `og-description: ${code}`)

        const { canonical } = document
        const origin = canonical?.origin ?? ""
        origins.add(origin)
        check(canonical?.protocol === "https:", `canonical-absolute: ${code}`)
        check(canonical?.href === `${origin}${page.route}`, `canonical-path: ${code}`)
        check(document.meta("og:url").join() === canonical?.href, `og-url: ${code}`)

        const alternates = alternatesOf(document.links("alternate"))
        const english = `${origin}${routeOf(page.id, "en")}`
        check(alternates.size === 3, `alternates-count: ${code}`)
        check(alternates.get("en") === english, `alternate-en: ${code}`)
        check(alternates.get("x-default") === english, `alternate-default: ${code}`)
        check(
          alternates.get("pt-br") === `${origin}${routeOf(page.id, "pt-BR")}`,
          `alternate-pt: ${code}`
        )
      }
      check(origins.size === 1, "canonical-origin-differs")
    })
  })

  it("declares only a WebSite on Home and only a Person on About", async () => {
    const keys: Partial<Record<PageId, string>> = {
      home: "@context,@type,inLanguage,name,url",
      about: "@context,@type,name",
    }
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const { jsonLd, canonical } = parse(read(fileOf(page.route)))
        check(jsonLd.length === (keys[page.id] ? 1 : 0), `json-ld-count: ${code}`)
        for (const item of jsonLd) {
          check(Object.keys(item).sort().join() === keys[page.id], `json-ld-keys: ${code}`)
          check(item["@type"] === (page.id === "home" ? "WebSite" : "Person"), `type: ${code}`)
          const { name } = data.pages[page.id === "home" ? "home" : "about"].jsonLd
          check(item.name === name, `name: ${code}`)
          if (page.id !== "home") continue
          check(item.url === canonical?.href, `url: ${code}`)
          check(item.inLanguage === page.locale, `in-language: ${code}`)
        }
      }
    })
  })

  it("navigates by page title and resolves every internal link and anchor", async () => {
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      const documents = new Map(PAGES.map(({ route }) => [route, parse(read(fileOf(route)))]))
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = documents.get(page.route)
        const base = document?.canonical
        if (!document || !base) throw new Error(`link-base: ${code}`)
        check(new Set(document.ids).size === document.ids.length, `id-repeated: ${code}`)

        const internal = document.anchors.flatMap(({ href, text }, index) => {
          const link = `link ${index + 1}: ${code}`
          const url = quietly(link, () => new URL(href, base))
          check(href !== "" && url.protocol === "https:", `protocol of ${link}`)
          if (url.origin !== base.origin) return []
          const target = documents.get(url.pathname)
          check(target !== undefined, `target of ${link}`)
          const anchor = url.hash.slice(1)
          check(anchor === "" || target?.ids.includes(anchor) === true, `anchor of ${link}`)
          return [{ route: url.pathname, text }]
        })

        for (const other of PAGES.filter(({ route }) => route !== page.route)) {
          const found = internal.filter(({ route }) => route === other.route)
          if (other.locale === page.locale) {
            const title = words(data.pages[other.id][other.locale].title)
            check(
              found.some(({ text }) => text === title),
              `navigation to ${other.id}: ${code}`
            )
          } else if (other.id === page.id) {
            check(found.length > 0, `language-switch: ${code}`)
          }
        }
      }
    })
  })

  it("anchors each experience by its ID and links every contact channel", async () => {
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      for (const locale of ["en", "pt-BR"] as const) {
        const experience = parse(read(fileOf(routeOf("experience", locale))))
        for (const { id } of data.experience) {
          check(experience.ids.includes(id), `experience ${id}: ${locale}`)
        }
        const contact = parse(read(fileOf(routeOf("contact", locale))))
        for (const { kind, url } of data.site.channels[locale]) {
          check(
            contact.anchors.some(({ href }) => href === url),
            `channel ${kind}: ${locale}`
          )
        }
      }
    })
  })

  for (const preview of [false, true]) {
    const name = preview ? "preview" : "production"
    it(`lists the ten translated addresses and sets the indexing in ${name}`, async () => {
      await withShowcase(createContent(SPECIAL), preview, ({ read }) => {
        const entries = new Map(
          [...read("sitemap-0.xml").matchAll(/<url>([\s\S]*?)<\/url>/g)].map(([, entry]) => [
            decode(/<loc>([^<]*)<\/loc>/.exec(entry)?.[1].trim() ?? ""),
            alternatesOf(parse(entry).named("xhtml:link")),
          ])
        )
        check(entries.size === PAGES.length, "sitemap-count")
        for (const page of PAGES) {
          const code = codeOf(page)
          const { canonical, meta } = parse(read(fileOf(page.route)))
          const noindex = meta("robots").some((value) => /\bnoindex\b/i.test(value))
          check(noindex === preview, `noindex: ${code}`)
          const alternates = entries.get(canonical?.href ?? "")
          const origin = canonical?.origin ?? ""
          check(alternates !== undefined, `sitemap: ${code}`)
          check(
            alternates?.get("en") === `${origin}${routeOf(page.id, "en")}` &&
              alternates.get("pt-br") === `${origin}${routeOf(page.id, "pt-BR")}`,
            `sitemap-alternates: ${code}`
          )
        }
      })
    })
  }

  it("offers the theme and keeps one fixed script, whatever the content says", async () => {
    const scripts = new Set<string>()
    for (const mark of [SPECIAL, PROBE]) {
      await withShowcase(createContent(mark), false, ({ read }) => {
        for (const page of PAGES) {
          const document = parse(read(fileOf(page.route)))
          const themes = document.elements.filter(
            ({ attributes }) => attributes.get("id") === "theme"
          )
          check(themes.length === 1, `theme: ${codeOf(page)}`)
          check(themes[0]?.attributes.get("role") === "switch", `switch: ${codeOf(page)}`)
          check(document.code.join("") !== "", `script-missing: ${codeOf(page)}`)
          scripts.add(JSON.stringify(document.code))
        }
      })
    }
    check(scripts.size === 1, "script-varies")
  })

  it("shows both languages in a fixed order and links only the other one", async () => {
    const codes: Record<Locale, string> = { en: "EN", "pt-BR": "PT-BR" }
    const names: Record<Locale, string> = { en: "English", "pt-BR": "Português (Brasil)" }
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const document = parse(html)
        const other = page.locale === "en" ? "pt-BR" : "en"
        const chip = /<div class="language"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? ""
        check(parse(chip).text === words("EN PT-BR"), `chip-order: ${code}`)

        const current = new RegExp(`<span aria-current="true">${codes[page.locale]}</span>`)
        check(current.test(chip), `chip-current: ${code}`)
        check(parse(chip).anchors.length === 1, `chip-links: ${code}`)
        check(parse(chip).anchors[0]?.text === words(codes[other]), `chip-code: ${code}`)

        const link = focusablesOf(document)[1]?.attributes
        check(link?.get("href") === routeOf(page.id, other), `second-focus: ${code}`)
        check(link?.get("lang") === other, `chip-lang: ${code}`)
        check(link?.get("hreflang") === other, `chip-hreflang: ${code}`)
        const name = link?.get("aria-label") ?? ""
        check(name.includes(codes[other]) && name.includes(names[other]), `chip-name: ${code}`)
      }
    })
  })

  it("names the theme switch and hides it without JavaScript", async () => {
    const switches: Record<Locale, string> = { en: "Dark mode", "pt-BR": "Modo escuro" }
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = parse(read(fileOf(page.route)))
        check(document.named("button").length === 1, `theme-controls: ${code}`)
        const toggle = focusablesOf(document)[2]
        check(toggle?.name === "button", `theme-button: ${code}`)
        check(toggle?.attributes.get("type") === "button", `theme-button-type: ${code}`)
        check(toggle?.attributes.get("id") === "theme", `switch-id: ${code}`)
        check(toggle?.attributes.get("role") === "switch", `switch-role: ${code}`)
        check(toggle?.attributes.has("aria-checked") === true, `switch-state: ${code}`)
        check(toggle?.attributes.get("aria-label") === switches[page.locale], `switch: ${code}`)
        check(
          !document.elements.some(({ attributes }) => Number(attributes.get("tabindex")) > 0),
          `tabindex: ${code}`
        )
        check(
          document.named("html")[0]?.attributes.has("data-scripted") === false,
          `scripted-markup: ${code}`
        )
      }
      check(
        /:root:not\(\[data-scripted\]\) \.theme \{\s*display: none;/.test(read("showcase.css")),
        "theme-shown-without-script"
      )
      const thumb = /\n\.thumb \{([^}]*)\}/.exec(read("showcase.css"))?.[1] ?? ""
      check(/\bbackground: var\(--background\);/.test(thumb), "thumb-background")
      check(/\bcolor: var\(--foreground\);/.test(thumb), "thumb-icon")
      check(!/\bborder(?:-color)?:/.test(thumb), "thumb-border")
      check(
        !/\.language a[^{]*\{[^}]*text-decoration[^}]*none/.test(read("showcase.css")),
        "language-underline"
      )
    })
  })

  it("switches from Auto to the opposite theme and back to the system", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const code = themeScriptOf(read)
      for (const dark of [false, true]) {
        const [own, opposite] = dark ? ["dark", "light"] : ["light", "dark"]
        const page = runTheme(code, { dark })
        check(page.beforeParsing.scripted !== undefined, `scripted: ${own}`)
        check(page.state() === `none/light dark/${dark}`, `auto: ${own}`)

        page.press()
        check(page.html.dataset.switching !== undefined, `transitions-running: ${own}`)
        page.nextFrame()
        check(page.html.dataset.switching === undefined, `transitions-suspended: ${own}`)
        check(page.state() === `${opposite}/${opposite}/${!dark}`, `opposite: ${own}`)
        check(page.store.get("theme") === opposite, `saved-opposite: ${own}`)

        // A saved choice stays, even while the system has the same theme.
        page.changeSystem(!dark)
        page.changeSystem(dark)
        check(page.state() === `${opposite}/${opposite}/${!dark}`, `fixed: ${own}`)

        page.press()
        check(page.state() === `none/light dark/${dark}`, `back-to-auto: ${own}`)
        check(!page.store.has("theme"), `choice-removed: ${own}`)
        check(page.writes.join() === `theme=${opposite},-theme`, `one-write-per-press: ${own}`)
        page.changeSystem(!dark)
        check(page.state() === `none/light dark/${!dark}`, `follows-system: ${own}`)
      }
    })
  })

  it("applies the saved theme before parsing and falls back to Auto", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const code = themeScriptOf(read)
      for (const saved of ["light", "dark"]) {
        const page = runTheme(code, { saved, dark: saved === "light" })
        check(page.beforeParsing.theme === saved, `first-paint: ${saved}`)
        check(page.beforeParsing.scheme === saved, `first-scheme: ${saved}`)
        check(page.state() === `${saved}/${saved}/${saved === "dark"}`, `saved: ${saved}`)
        page.store.set("theme", "system")
        page.restore()
        check(page.state() === `none/light dark/${saved === "light"}`, `restored: ${saved}`)

        // Saved by an earlier version while the system already had the same theme.
        const same = runTheme(code, { saved, dark: saved === "dark" })
        same.changeSystem(saved === "light")
        check(same.state() === `${saved}/${saved}/${saved === "dark"}`, `saved-as-system: ${saved}`)
        same.press()
        check(same.state() === `none/light dark/${saved === "light"}`, `left-saved: ${saved}`)
        check(!same.store.has("theme"), `left-saved-removed: ${saved}`)
      }
      for (const saved of [undefined, "system", "sepia", ""]) {
        const page = runTheme(code, { saved, dark: true })
        check(page.state() === "none/light dark/true", `fallback: ${saved}`)
        page.press()
        check(page.state() === "light/light/false", `fallback-choice: ${saved}`)
      }
      const blocked = runTheme(code, { dark: false, blocked: "everything" })
      check(blocked.state() === "none/light dark/false", "blocked-start")
      blocked.press()
      check(blocked.state() === "dark/dark/true", "blocked-choice")
    })
  })

  it("keeps the theme on screen when storage is blocked, also after the page cache", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const code = themeScriptOf(read)
      for (const blocked of ["reads", "writes", "everything"] as const) {
        const page = runTheme(code, { dark: false, blocked })
        page.press()
        check(page.state() === "dark/dark/true", `choice: ${blocked}`)
        page.restore()
        check(page.state() === "dark/dark/true", `choice-restored: ${blocked}`)
        page.press()
        check(page.state() === "none/light dark/false", `auto: ${blocked}`)
        page.changeSystem(true)
        page.restore()
        check(page.state() === "none/light dark/true", `auto-restored: ${blocked}`)
      }

      // The old choice cannot be removed, and must not come back with the page.
      const stuck = runTheme(code, { saved: "dark", dark: false, blocked: "writes" })
      stuck.press()
      stuck.restore()
      check(stuck.state() === "none/light dark/false", "old-choice-returned")
      stuck.block("nothing")
      stuck.press()
      stuck.press()
      stuck.store.set("theme", "dark")
      stuck.restore()
      check(stuck.state() === "dark/dark/true", "storage-ignored-after-recovery")

      const late = runTheme(code, { saved: "dark", dark: false })
      late.block("reads")
      late.restore()
      check(late.state() === "dark/dark/true", "saved-choice-lost")
    })
  })

  it("puts the controls before the menu and leaves the Home link to it", async () => {
    const data = createContent(SPECIAL)
    await withShowcase(data, false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const header = /<header[\s\S]*?<\/header>/.exec(html)?.[0] ?? ""
        const stops = focusablesOf(parse(header)).map(
          ({ name, attributes }) => attributes.get("href") ?? name
        )
        const menu = PAGES.filter(({ locale }) => locale === page.locale).map(({ route }) => route)
        const other = routeOf(page.id, page.locale === "en" ? "pt-BR" : "en")
        check(stops.join() === [other, "button", ...menu].join(), `header-order: ${code}`)
        const site = words(data.pages.home.jsonLd.name)
        check(!parse(header).text.includes(site), `name-in-header: ${code}`)
        const footer = /<footer[\s\S]*?<\/footer>/.exec(html)?.[0] ?? ""
        check(parse(footer).text === site, `name-in-footer: ${code}`)
      }
    })
  })

  it("leads Contact with the question and LinkedIn, for one, two or three channels", async () => {
    const urls: Record<string, string> = {
      email: "mailto:person@example.com",
      github: "https://www.example.com/code/",
      linkedin: "https://www.example.com/profile/",
    }
    const addresses: Record<string, string> = {
      email: "person@example.com",
      github: "example.com/code",
      linkedin: "example.com/profile",
    }
    for (const [kinds, order] of [
      [["github"], ["github"]],
      [["linkedin"], ["linkedin"]],
      [
        ["linkedin", "github"],
        ["linkedin", "github"],
      ],
      [
        ["email", "github", "linkedin"],
        ["linkedin", "email", "github"],
      ],
    ]) {
      const data = createContent(SPECIAL)
      for (const locale of ["en", "pt-BR"] as const) {
        data.site.channels[locale] = kinds.map((kind) => ({ kind, url: urls[kind] }))
        Object.assign(data.pages.contact[locale].channelLabels, { email: `Sample mail ${locale}` })
      }
      await withShowcase(data, false, ({ read }) => {
        for (const locale of ["en", "pt-BR"] as const) {
          const code = `${kinds.join("+")}/${locale}`
          const html = read(fileOf(routeOf("contact", locale)))
          const { title, copy, channelLabels } = data.pages.contact[locale]
          const labels = new Map(Object.entries(channelLabels))
          const main = /<main[\s\S]*?<\/main>/.exec(html)?.[0] ?? ""
          const text = parse(main).text
          const places = [title, copy.heading, copy.body, ...order.map((k) => labels.get(k) ?? "")]
          const found = places.map((place) => text.indexOf(words(place).trimEnd()))
          check(!found.includes(-1), `contact-text: ${code}`)
          check(found.join() === [...found].sort((a, b) => a - b).join(), `contact-order: ${code}`)
          check(/<h1[^>]*>[^<]*<\/h1><h2>/.test(main), `question-after-title: ${code}`)
          const { anchors, named } = parse(main)
          check(
            anchors.map(({ href }) => href).join() === order.map((kind) => urls[kind]).join(),
            `channel-order: ${code}`
          )
          check(
            anchors.every(({ text: link }, index) => link.endsWith(words(addresses[order[index]]))),
            `channel-address: ${code}`
          )
          check(named("li").length === kinds.length, `channel-count: ${code}`)
          // The arrow means another site, and an e-mail opens none.
          const arrows = main
            .split("<li>")
            .slice(1)
            .map((item) => item.includes('class="arrow"'))
          check(
            arrows.join() === order.map((kind) => kind !== "email").join(),
            `channel-arrow: ${code}`
          )
          check(/<\/ul><\/div><svg class="alpine-scene"/.test(main), `scene-last: ${code}`)
        }
      })
    }
  })

  it("refuses a channel whose address does not fit its kind", async () => {
    const buildShowcase = await loadBuild()
    const https = { message: "External links must use HTTPS" }
    const single = { message: "E-mail links must have a single address" }
    for (const { kind, url, error } of [
      { kind: "linkedin", url: "http://example.com/profile", error: https },
      { kind: "github", url: "mailto:person@example.com", error: https },
      { kind: "email", url: "https://example.com/mail", error: single },
      { kind: "email", url: "mailto:person@example.com?bcc=other@example.com", error: single },
      { kind: "email", url: "mailto:one@example.com,two@example.com", error: single },
      { kind: "email", url: "mailto:one@example.com%2Ctwo@example.com", error: single },
      { kind: "email", url: "mailto:one@example.com%2Ctwo", error: single },
      { kind: "email", url: "mailto:person@example.com%0ABcc:other", error: single },
      { kind: "email", url: "mailto:person@example.com;other", error: single },
      { kind: "email", url: "mailto:person@example.com#other", error: single },
      { kind: "email", url: "mailto:person@example", error: single },
    ]) {
      const data = createContent(SPECIAL)
      data.site.channels.en = [{ kind, url }]
      Object.assign(data.pages.contact.en.channelLabels, { email: "Sample mail" })
      const outDir = mkdtempSync(join(tmpdir(), "portfolio-showcase-"))
      try {
        assert.throws(() => buildShowcase(outDir, data, { version: VERSION, preview: true }), error)
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    }
  })

  it("ends the opening of every page with its own decorative scene", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const scenes = parse(html)
          .named("svg")
          .filter(({ attributes }) => attributes.get("class") === "alpine-scene")
        check(
          scenes.map(({ attributes }) => attributes.get("data-scene")).join() === page.id,
          `scene: ${code}`
        )
        check(
          scenes.every(({ attributes }) => attributes.get("aria-hidden") === "true"),
          `scene-exposed: ${code}`
        )
        const opening = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? ""
        check(opening.endsWith("</svg></section>"), `scene-position: ${code}`)
      }
    })
  })

  it("keeps each scene inert, self-contained and colored by the stylesheet", async () => {
    const shapes = [
      "svg",
      "defs",
      "g",
      "path",
      "circle",
      "use",
      "clippath",
      "lineargradient",
      "stop",
    ]
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const css = read("showcase.css")
      check(!/@import/i.test(css), "stylesheet-loads-file")
      check(
        [...css.matchAll(/url\(([^)]*)\)/gi)].every(([, url]) => /^\/fonts\/[\w.-]+$/.test(url)),
        "stylesheet-loads-other-file"
      )
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const scene = /<svg class="alpine-scene"[\s\S]*?<\/svg>/.exec(html)?.[0] ?? ""
        const { elements, ids, text } = parse(scene)
        check(
          elements.every(({ name }) => shapes.includes(name)),
          `scene-element: ${code}`
        )
        check(text.trim() === "", `scene-text: ${code}`)
        check(!/marker/i.test(scene), `waypoint: ${code}`)
        check(!/https?:|\/\/|data:|javascript:|@import/i.test(scene), `scene-address: ${code}`)

        check(
          ids.every((id) => id.startsWith(`alpine-${page.id}-`)),
          `scene-id: ${code}`
        )
        check(new Set(ids).size === ids.length, `scene-id-repeated: ${code}`)
        const references = new Set<string>()
        const colors = new Set<string>()
        for (const { attributes } of elements) {
          for (const [name, value] of attributes) {
            check(!/^(?:on|style$|tabindex$|xlink:)/.test(name), `scene-attribute: ${code}`)
            const reference = /^url\(#([\w-]+)\)$/.exec(value)?.[1]
            if (name === "href") {
              check(value.startsWith("#"), `scene-href: ${code}`)
              references.add(value.slice(1))
            } else if (reference) references.add(reference)
            else check(!value.includes("url("), `scene-url: ${code}`)
            if (!["fill", "stroke", "stop-color"].includes(name) || reference) continue
            const color = /^var\((--alpine-[\w-]+)\)$/.exec(value)?.[1]
            check(color !== undefined || value === "none", `scene-color: ${code}`)
            if (color) colors.add(color)
          }
        }
        check(
          [...references].every((id) => ids.includes(id)),
          `scene-reference: ${code}`
        )
        check(colors.size > 0, `scene-unpainted: ${code}`)
        for (const color of colors) {
          const pair = `${color}: var\\(--alpine-day, #[\\da-f]{6}\\) var\\(--alpine-night, #[\\da-f]{6}\\);`
          check(new RegExp(pair).test(css), `scene-undeclared ${color}: ${code}`)
        }
      }
    })
  })

  it("keeps scenes static and leaves them out of print", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const css = read("showcase.css")
      check(!/\banimation(?:-\w+)?:|@keyframes/.test(css), "animation")
      check(!css.includes("alpine-marker"), "waypoint-style")
      // The print rule has the same specificity, so it only wins as the last one.
      const displays = [...css.matchAll(/\.alpine-scene \{[^}]*?\bdisplay: (\w+);/g)]
      check(displays.map(([, display]) => display).join() === "block,none", "scene-printed")
    })
  })

  it("serves the Geist files of the Astro pages from the site itself", async () => {
    const web = createRequire(join(root, "apps/web/package.json"))
    const astro = readFileSync(join(root, "apps/web/src/styles/fonts.ts"), "utf8")
    const range = /"(U\+[^"]+)"/.exec(astro)?.[1] ?? "no-range"
    await withShowcase(createContent(SPECIAL), false, ({ files, read, bytes }) => {
      const css = read("showcase.css")
      const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, face]) => face)
      const fonts = ["geist", "geist-mono"].map((name) => {
        const source = `@fontsource-variable/${name}/files/${name}-latin-wght-normal.woff2`
        check(astro.includes(`"${source}?url"`), `astro-font: ${name}`)
        const original = quietly(`font-not-installed: ${name}`, () =>
          readFileSync(web.resolve(source))
        )
        const hash = createHash("sha256").update(original).digest("hex").slice(0, 10)
        const file = `fonts/${name}-latin-wght-normal.${hash}.woff2`
        check(files.includes(file) && bytes(file).equals(original), `font-copy: ${name}`)
        const license = read(`fonts/${name}-LICENSE.txt`)
        check(/^Copyright .*Geist/.test(license), `copyright: ${name}`)
        check(license.includes("SIL OPEN FONT LICENSE Version 1.1"), `license: ${name}`)
        return `/${file}`
      })
      check(files.filter((file) => file.endsWith(".woff2")).length === 2, "font-count")
      check(faces.length === 2, "face-count")
      // `ch` follows the zero of the font, so the columns would change with it.
      check(!/\d(?:ch|ex)\b/.test(css), "width-from-font")
      for (const [index, family] of ["Geist Variable", "Geist Mono Variable"].entries()) {
        const face = faces[index] ?? ""
        check(face.includes(`font-family:"${family}"`), `family: ${family}`)
        check(face.includes(`url(${fonts[index]}) format("woff2-variations")`), `src: ${family}`)
        for (const rule of ["font-display:optional", "font-weight:100 900", "font-style:normal"]) {
          check(face.includes(rule) && astro.includes(rule), `${rule}: ${family}`)
        }
        check(face.includes(`unicode-range:${range}`), `unicode-range: ${family}`)
        check(new RegExp(`--font-\\w+: "${family}"`).test(css), `token: ${family}`)
      }
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const preloads = parse(html).links("preload")
        check(preloads.length === 1, `preload-count: ${code}`)
        const preload = preloads[0]?.attributes
        check(preload?.get("href") === fonts[0], `preload-sans: ${code}`)
        check(preload?.get("as") === "font", `preload-as: ${code}`)
        check(preload?.get("type") === "font/woff2", `preload-type: ${code}`)
        check(preload?.has("crossorigin") === true, `preload-crossorigin: ${code}`)
        check(html.indexOf('"preload"') < html.indexOf('"stylesheet"'), `preload-late: ${code}`)
      }
    })
  })

  it("stops before writing anything when the fonts are not installed", async () => {
    const data = createContent(SPECIAL)
    const copy = mkdtempSync(join(tmpdir(), "portfolio-showcase-root-"))
    const outDir = join(copy, "out")
    try {
      for (const file of ["build.mjs", "render.mjs", "scenes.mjs", "scenes", "style.css"]) {
        cpSync(join(root, "showcase", file), join(copy, "showcase", file), { recursive: true })
      }
      cpSync(join(root, "apps/web/package.json"), join(copy, "apps/web/package.json"))
      const buildShowcase = await loadBuild(copy)
      assert.throws(
        () => buildShowcase(outDir, data, { version: VERSION, preview: true }),
        /^Error: Showcase font file .*geist-latin-wght-normal\.woff2 is not installed$/
      )
      check(!readdirSync(copy).includes("out"), "wrote-without-fonts")
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it("lets browsers keep only the hashed fonts on Vercel", async () => {
    const { headers } = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"))
    check(Array.isArray(headers) && headers.length === 1, "vercel-headers")
    const [{ source, headers: values }] = headers
    assert.deepEqual(values, [
      { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
    ])
    await withShowcase(createContent(SPECIAL), false, ({ files }) => {
      const kept = files.filter((file) => new RegExp(`^${source}$`).test(`/${file}`))
      check(kept.length === 2, "cached-count")
      check(
        kept.every((file) => /\.[\da-f]{10}\.woff2$/.test(file)),
        "cached-without-hash"
      )
    })
  })

  it("escapes a text that tries to close a script or open an element", async () => {
    const data = createContent(PROBE)
    await withShowcase(data, false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = parse(read(fileOf(page.route)))
        const { description } = data.pages[page.id][page.locale].seo
        check(
          !document.elements.some(({ attributes }) => attributes.has("data-probe")),
          `injected-element: ${code}`
        )
        check(
          document.headings[0] === words(headingOf(data, page.id, page.locale)),
          `escaped-h1: ${code}`
        )
        check(document.meta("description").join() === description, `escaped-meta: ${code}`)
        if (page.id !== "home" && page.id !== "about") continue
        const { name } = data.pages[page.id].jsonLd
        check(
          document.jsonLd.length === 1 && document.jsonLd[0].name === name,
          `escaped-json-ld: ${code}`
        )
      }
    })
  })

  it("shows at most three featured projects per language in catalog order", async () => {
    const order = ["gamma", "alpha", "delta", "beta"]
    const data = createContent(
      SPECIAL,
      order.map((name) => projectOf(name, SPECIAL))
    )
    await withShowcase(data, false, ({ read }) => {
      for (const locale of ["en", "pt-BR"] as const) {
        const cards = projectCardsOf(parse(read(fileOf(routeOf("home", locale)))))
        const expected = order.slice(0, 3).map((name) => `project-${name}`)
        check(cards.join() === expected.join(), `home-highlights-order: ${locale}`)
        check(!cards.includes(`project-${order[3]}`), `home-highlights-extra: ${locale}`)
      }
    })
  })

  it("uses each language's text for Home highlights", async () => {
    const data = createContent(SPECIAL, [
      projectOf("english-only", SPECIAL, { locales: ["en"] }),
      projectOf("both", SPECIAL),
      projectOf("pt-third", SPECIAL),
      projectOf("both-extra", SPECIAL),
      projectOf("last", SPECIAL),
    ])
    await withShowcase(data, false, ({ read }) => {
      const en = projectCardsOf(parse(read(fileOf(routeOf("home", "en")))))
      check(
        en.join() === ["english-only", "both", "pt-third"].map((name) => `project-${name}`).join(),
        "home-en-language"
      )
      const pt = projectCardsOf(parse(read(fileOf(routeOf("home", "pt-BR")))))
      check(
        pt.join() === ["both", "pt-third", "both-extra"].map((name) => `project-${name}`).join(),
        "home-pt-language"
      )
      check(!pt.includes("project-english-only"), "home-pt-absent-language")
    })
  })

  it("filters out unfeatured projects before limiting Home highlights to three", async () => {
    const data = createContent(SPECIAL, [
      projectOf("plain", SPECIAL, { featured: false }),
      projectOf("first", SPECIAL),
      projectOf("second", SPECIAL),
      projectOf("third", SPECIAL),
    ])
    await withShowcase(data, false, ({ read }) => {
      for (const locale of ["en", "pt-BR"] as const) {
        const cards = projectCardsOf(parse(read(fileOf(routeOf("home", locale)))))
        check(
          cards.join() === ["first", "second", "third"].map((name) => `project-${name}`).join(),
          `featured-before-limit: ${locale}`
        )
        check(!cards.includes("project-plain"), `unfeatured-on-home: ${locale}`)
      }
    })
  })

  it("omits the Home projects section and CTA when no project is eligible in the language", async () => {
    const data = createContent(SPECIAL, [
      projectOf("english-only", SPECIAL, { locales: ["en"] }),
      projectOf("plain", SPECIAL, { featured: false }),
    ])
    await withShowcase(data, false, ({ read }) => {
      const copy = data.pages.home["pt-BR"]
      const home = parse(read(fileOf(routeOf("home", "pt-BR"))))
      check(!home.text.includes(words(copy.projects.title)), "projects-section-shown")
      check(
        !home.anchors.some(({ text }) => text === words(copy.projects.cta.label)),
        "projects-cta-shown"
      )
      check(
        home.anchors.some(({ text }) => text === words(copy.contact.cta.label)),
        "contact-cta-missing"
      )

      const enCopy = data.pages.home.en
      const en = parse(read(fileOf(routeOf("home", "en"))))
      check(projectCardsOf(en).join() === "project-english-only", "en-card-missing")
      check(en.text.includes(words(enCopy.projects.title)), "en-section-missing")
      check(
        en.anchors.some(({ text }) => text === words(enCopy.projects.cta.label)),
        "en-cta-missing"
      )
    })
  })

  it("keeps every project with local text in the catalog, unaffected by highlights", async () => {
    const order = ["zeta", "missing-pt", "alpha", "beta", "gamma", "omega"]
    const data = createContent(SPECIAL, [
      projectOf("zeta", SPECIAL),
      projectOf("missing-pt", SPECIAL, { locales: ["en"] }),
      projectOf("alpha", SPECIAL, { featured: false }),
      projectOf("beta", SPECIAL),
      projectOf("gamma", SPECIAL, { featured: false }),
      projectOf("omega", SPECIAL),
    ])
    await withShowcase(data, false, ({ read }) => {
      const en = projectCardsOf(parse(read(fileOf(routeOf("projects", "en")))))
      check(en.join() === order.map((name) => `project-${name}`).join(), "catalog-en-order")
      const pt = projectCardsOf(parse(read(fileOf(routeOf("projects", "pt-BR")))))
      check(
        pt.join() ===
          order
            .filter((name) => name !== "missing-pt")
            .map((name) => `project-${name}`)
            .join(),
        "catalog-pt-order"
      )
    })
  })

  it("leaves the listed routes to Astro only in the versions of a pull request", () => {
    const listed = ["/", "/pt-br/sobre"]
    const isAstro = (files: Map<string, string>) =>
      PAGES.filter(({ route }) => files.get(fileOf(route)) === ASTRO_PAGE).map(({ route }) => route)
    const preview = runOnVercel(listed, "preview")
    assert.equal(preview.status, 0, "preview-failed")
    assert.deepEqual(isAstro(preview.files), listed)
    // The other files are the ones of a list without routes, also the sitemap with the ten of them.
    const whole = runOnVercel([], "preview")
    assert.deepEqual(isAstro(whole.files), [])
    for (const [file, bytes] of whole.files) {
      if (listed.some((route) => fileOf(route) === file)) continue
      check(preview.files.get(file) === bytes, `preview-other: ${file}`)
    }
    check(preview.files.size === whole.files.size, "preview-files")
    for (const environment of ["production", undefined, "", "development", "Preview"]) {
      const name = environment ?? "absent"
      const covered = runOnVercel(listed, environment)
      assert.equal(covered.status, 0, `failed: ${name}`)
      assert.deepEqual(isAstro(covered.files), [], name)
      // Byte by byte what is published without the list.
      const before = runOnVercel([], environment)
      check(covered.files.size === before.files.size, `files: ${name}`)
      for (const [file, bytes] of before.files) {
        check(covered.files.get(file) === bytes, `${name}: ${file}`)
      }
    }
  })

  it("stops before writing when a listed route is unknown, repeated or not built by Astro", () => {
    const built = PAGES.map(({ route }) => route).filter((route) => route !== "/about")
    for (const environment of ["preview", "production", undefined]) {
      for (const [routes, problem] of [
        [["/blog"], /route \/blog is not one of the showcase/],
        [["/projects/"], /route \/projects\/ is not one of the showcase/],
        [["/projects", "/", "/projects"], /route \/projects is listed twice/],
        [["/", "/about"], /route \/about has no Astro page/],
      ] as const) {
        const name = `${environment ?? "absent"}: ${routes.join()}`
        const { status, stderr, files } = runOnVercel(routes, environment, built)
        assert.notEqual(status, 0, name)
        assert.match(stderr, problem, name)
        check(!files.has("showcase.css"), `wrote: ${name}`)
        for (const route of built) {
          check(files.get(fileOf(route)) === ASTRO_PAGE, `changed ${route}: ${name}`)
        }
      }
    }
  })

  it("runs after the web build on Vercel and stays out of the Docker context", () => {
    const { buildCommand } = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"))
    check(
      typeof buildCommand === "string" && buildCommand.endsWith(" && node showcase/build.mjs"),
      "vercel-build-command"
    )
    const rules = readFileSync(join(root, ".dockerignore"), "utf8").split(/\r?\n/)
    check(rules.includes("showcase"), "dockerignore-missing")
    check(!rules.some((rule) => rule.startsWith("!showcase")), "dockerignore-reincluded")
  })
})
