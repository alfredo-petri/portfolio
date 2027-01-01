import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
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
const loadBuild = async (): Promise<BuildShowcase> => {
  try {
    const module = await import(pathToFileURL(join(root, "showcase/build.mjs")).href)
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

/** Runs the page script against the few browser features it uses. */
const runTheme = (
  code: string,
  { saved, dark, blocked = false }: { saved?: string; dark: boolean; blocked?: boolean }
) => {
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const listen = (type: string, listener: (event: unknown) => void): void => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener])
  }
  const emit = (type: string, event: unknown = {}): void => {
    for (const listener of listeners.get(type) ?? []) listener(event)
  }
  const controlOf = (id: string) => {
    const attributes = new Map<string, string>()
    return {
      id,
      attributes,
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    }
  }
  const controls = { theme: controlOf("theme"), "theme-auto": controlOf("theme-auto") }
  const store = new Map<string, string>(saved === undefined ? [] : [["theme", saved]])
  const writes: string[] = []
  const storage = <T,>(run: () => T): T => {
    if (blocked) throw new Error("storage-blocked")
    return run()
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
      getElementById: (id: keyof typeof controls) => (parsed ? controls[id] : null),
      addEventListener: listen,
    },
    localStorage: {
      getItem: (key: string) => storage(() => store.get(key) ?? null),
      setItem: (key: string, value: string) =>
        storage(() => {
          writes.push(`${key}=${value}`)
          store.set(key, value)
        }),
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
    /** Fixed theme, color scheme, switch state and Auto state. */
    state: () =>
      [
        html.dataset.theme ?? "none",
        html.style.colorScheme,
        controls.theme.attributes.get("aria-checked"),
        controls["theme-auto"].attributes.get("aria-pressed"),
      ].join("/"),
    press: (id: keyof typeof controls) =>
      emit("click", {
        target: {
          closest: (selector: string) =>
            selector.split(/\s*,\s*/).includes(`#${id}`) ? controls[id] : null,
        },
      }),
    changeSystem: (matches: boolean) => {
      system.matches = matches
      emit("system", { matches })
    },
    restore: () => emit("pageshow", { persisted: true }),
    nextFrame: () => {
      for (const frame of frames.splice(0)) frame()
    },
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

        const link = focusablesOf(document)[2]?.attributes
        check(link?.get("href") === routeOf(page.id, other), `third-focus: ${code}`)
        check(link?.get("lang") === other, `chip-lang: ${code}`)
        check(link?.get("hreflang") === other, `chip-hreflang: ${code}`)
        const name = link?.get("aria-label") ?? ""
        check(name.includes(codes[other]) && name.includes(names[other]), `chip-name: ${code}`)
      }
    })
  })

  it("names the theme switch and Auto and hides both without JavaScript", async () => {
    const switches: Record<Locale, string> = { en: "Dark mode", "pt-BR": "Modo escuro" }
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const document = parse(read(fileOf(page.route)))
        const [toggle, auto] = focusablesOf(document).slice(3, 5)
        for (const control of [toggle, auto]) {
          check(control?.name === "button", `theme-button: ${code}`)
          check(control?.attributes.get("type") === "button", `theme-button-type: ${code}`)
        }
        check(toggle?.attributes.get("id") === "theme", `switch-id: ${code}`)
        check(toggle?.attributes.get("role") === "switch", `switch-role: ${code}`)
        check(toggle?.attributes.has("aria-checked") === true, `switch-state: ${code}`)
        check(toggle?.attributes.get("aria-label") === switches[page.locale], `switch: ${code}`)
        check(auto?.attributes.get("id") === "theme-auto", `auto-id: ${code}`)
        check(auto?.attributes.has("aria-pressed") === true, `auto-state: ${code}`)
        check(auto?.attributes.get("aria-label")?.includes("Auto") === true, `auto-name: ${code}`)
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
        check(page.state() === `none/light dark/${dark}/true`, `auto: ${own}`)

        page.press("theme")
        check(page.html.dataset.switching !== undefined, `transitions-running: ${own}`)
        page.nextFrame()
        check(page.html.dataset.switching === undefined, `transitions-suspended: ${own}`)
        check(page.state() === `${opposite}/${opposite}/${!dark}/false`, `opposite: ${own}`)
        check(page.store.get("theme") === opposite, `saved-opposite: ${own}`)

        page.changeSystem(!dark)
        page.changeSystem(dark)
        check(page.state() === `${opposite}/${opposite}/${!dark}/false`, `fixed: ${own}`)

        page.press("theme-auto")
        check(page.state() === `none/light dark/${dark}/true`, `back-to-auto: ${own}`)
        check(page.store.get("theme") === "system", `saved-auto: ${own}`)
        page.press("theme-auto")
        check(page.state() === `none/light dark/${dark}/true`, `auto-again: ${own}`)
        check(
          page.writes.join() === `theme=${opposite},theme=system,theme=system`,
          `one-write-per-press: ${own}`
        )
        page.changeSystem(!dark)
        check(page.state() === `none/light dark/${!dark}/true`, `follows-system: ${own}`)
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
        check(page.state() === `${saved}/${saved}/${saved === "dark"}/false`, `saved: ${saved}`)
        page.store.set("theme", "system")
        page.restore()
        check(page.state() === `none/light dark/${saved === "light"}/true`, `restored: ${saved}`)
      }
      for (const saved of [undefined, "system", "sepia", ""]) {
        const page = runTheme(code, { saved, dark: true })
        check(page.state() === "none/light dark/true/true", `fallback: ${saved}`)
      }
      const blocked = runTheme(code, { dark: false, blocked: true })
      check(blocked.state() === "none/light dark/false/true", "blocked-start")
      blocked.press("theme")
      check(blocked.state() === "dark/dark/true/false", "blocked-choice")
    })
  })

  it("ends each opening with its decorative scene and leaves About without one", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      for (const page of PAGES) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const scenes = parse(html)
          .named("svg")
          .filter(({ attributes }) => attributes.get("class") === "alpine-scene")
        const expected = page.id === "about" ? "" : page.id
        check(
          scenes.map(({ attributes }) => attributes.get("data-scene")).join() === expected,
          `scene: ${code}`
        )
        check(
          scenes.every(({ attributes }) => attributes.get("aria-hidden") === "true"),
          `scene-exposed: ${code}`
        )
        const opening = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? ""
        check(
          opening.endsWith("</svg></section>") === (page.id !== "about"),
          `scene-position: ${code}`
        )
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
      check(!/url\(|@import/i.test(css), "stylesheet-loads-file")
      for (const page of PAGES.filter(({ id }) => id !== "about")) {
        const code = codeOf(page)
        const html = read(fileOf(page.route))
        const scene = /<svg class="alpine-scene"[\s\S]*?<\/svg>/.exec(html)?.[0] ?? ""
        const { elements, ids, text } = parse(scene)
        check(
          elements.every(({ name }) => shapes.includes(name)),
          `scene-element: ${code}`
        )
        check(text.trim() === "", `scene-text: ${code}`)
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

  it("animates scenes only without reduced motion and leaves them out of print", async () => {
    await withShowcase(createContent(SPECIAL), false, ({ read }) => {
      const css = read("showcase.css")
      const reduced = css.replace(
        /@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g,
        ""
      )
      check(/\banimation: alpine-marker 500ms ease-out backwards;/.test(css), "animation-missing")
      check(!/\banimation(?:-\w+)?:/.test(reduced), "animation-with-reduced-motion")
      const ends = [...css.matchAll(/animation-delay: (\d+)ms;/g)].map(([, delay]) => +delay + 500)
      check(Math.max(...ends) <= 1500, "animation-too-long")
      // The print rule has the same specificity, so it only wins as the last one.
      const displays = [...css.matchAll(/\.alpine-scene \{[^}]*?\bdisplay: (\w+);/g)]
      check(displays.map(([, display]) => display).join() === "block,none", "scene-printed")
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
