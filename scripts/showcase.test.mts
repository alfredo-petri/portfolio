import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

type Locale = "en" | "pt-BR"
type PageId = "home" | "about" | "experience" | "projects" | "contact"
type Localized<T> = Record<Locale, T>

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

const PAGES: { id: PageId; locale: Locale; route: string }[] = [
  { id: "home", locale: "en", route: "/" },
  { id: "about", locale: "en", route: "/about" },
  { id: "experience", locale: "en", route: "/experience" },
  { id: "projects", locale: "en", route: "/projects" },
  { id: "contact", locale: "en", route: "/contact" },
  { id: "home", locale: "pt-BR", route: "/pt-br" },
  { id: "about", locale: "pt-BR", route: "/pt-br/sobre" },
  { id: "experience", locale: "pt-BR", route: "/pt-br/experiencia" },
  { id: "projects", locale: "pt-BR", route: "/pt-br/projetos" },
  { id: "contact", locale: "pt-BR", route: "/pt-br/contato" },
]

const fileOf = (route: string): string => `${route}/index.html`.replace(/^\/+/, "")
const codeOf = ({ id, locale }: { id: PageId; locale: Locale }): string => `${id}/${locale}`
const routeOf = (id: PageId, locale: Locale): string =>
  PAGES.find((page) => page.id === id && page.locale === locale)?.route ?? ""

const both = <T,>(make: (locale: Locale) => T): Localized<T> => ({
  en: make("en"),
  "pt-BR": make("pt-BR"),
})

type ProjectText = { slug: string; title: string; description: string }

type Project = {
  id: string
  stack: string[]
  links: { github: string }
  featured: boolean
  type: "web"
  text: Record<Locale, ProjectText | null>
}

const projectOf = (
  name: string,
  mark: string,
  { featured = true, locales = ["en", "pt-BR"] }: { featured?: boolean; locales?: Locale[] } = {}
): Project => {
  const text = (locale: Locale): ProjectText => ({
    slug: `project-${name}`,
    title: `Sample project ${name} ${locale} ${mark}`,
    description: `Sample description ${name} ${locale} ${mark}`,
  })
  return {
    id: `project-${name}`,
    stack: ["TypeScript"],
    links: { github: `https://example.com/${name}?a=1&b=2` },
    featured,
    type: "web",
    text: {
      en: locales.includes("en") ? text("en") : null,
      "pt-BR": locales.includes("pt-BR") ? text("pt-BR") : null,
    },
  }
}

/** Fictional content (RG8): every text names its field and language and ends with `mark`. */
const createContent = (mark: string, projects?: Project[]) => {
  const text = (label: string, locale: Locale) => `Sample ${label} ${locale} ${mark}`
  const page = (id: PageId, locale: Locale) => ({
    title: text(`${id} title`, locale),
    route: routeOf(id, locale),
    seo: {
      title: text(`${id} seo title`, locale),
      description: text(`${id} seo description`, locale),
    },
  })
  const roleLink = (name: string, locale: Locale) => ({
    label: text(`role link ${name}`, locale),
    href: `${routeOf("experience", locale)}#role-${name}`,
  })
  return {
    profile: both((locale) => ({
      headline: text("headline", locale),
      introduction: text("introduction", locale),
      biography: [text("biography one", locale), text("biography two", locale)],
      specialties: [text("specialty one", locale), text("specialty two", locale)],
    })),
    experience: ["alpha", "beta", "gamma", "delta"].map((name, index) => ({
      id: `role-${name}`,
      start: `${2023 - index}-01`,
      end: index === 0 ? null : `${2023 - index}-12`,
      technologies: ["TypeScript"],
      text: both((locale) => ({
        organization: text(`organization ${name}`, locale),
        role: text(`role ${name}`, locale),
        summary: text(`summary ${name}`, locale),
        results: [text(`result ${name}`, locale)],
      })),
    })),
    projects: projects ?? ["alpha", "beta", "gamma"].map((name) => projectOf(name, mark)),
    site: {
      channels: both((locale) => [
        { kind: "linkedin", url: `https://example.com/profile?lang=${locale}&from=site` },
        { kind: "github", url: `https://example.com/code?lang=${locale}&from=site` },
      ]),
      blogInNavigation: both(() => false),
      privacyNotice: both(() => null),
    },
    pages: {
      home: {
        ...both((locale) => ({
          ...page("home", locale),
          specialties: { title: text("specialties heading", locale) },
          projects: {
            title: text("projects heading", locale),
            cta: { label: text("projects link", locale), href: routeOf("projects", locale) },
          },
          experience: {
            title: text("experience heading", locale),
            items: {
              "role-alpha": roleLink("alpha", locale),
              "role-beta": roleLink("beta", locale),
            },
          },
          contact: {
            cta: { label: text("contact link", locale), href: routeOf("contact", locale) },
          },
        })),
        jsonLd: { "@type": "WebSite", name: `Sample site ${mark}` },
      },
      about: {
        ...both((locale) => page("about", locale)),
        jsonLd: { "@type": "Person", name: `Sample person ${mark}` },
      },
      experience: both((locale) => page("experience", locale)),
      projects: both((locale) => ({
        ...page("projects", locale),
        linkLabels: {
          "project-alpha": { github: text("code alpha", locale) },
          "project-beta": { github: text("code beta", locale) },
          "project-gamma": { github: text("code gamma", locale) },
        },
      })),
      contact: both((locale) => ({
        ...page("contact", locale),
        copy: { heading: text("contact heading", locale), body: text("contact body", locale) },
        channelLabels: {
          linkedin: text("linkedin label", locale),
          github: text("github label", locale),
        },
      })),
    },
  }
}

type Content = ReturnType<typeof createContent>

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
          const themes = document
            .named("select")
            .filter(({ attributes }) => attributes.get("id") === "theme")
          check(themes.length === 1, `theme: ${codeOf(page)}`)
          check(document.code.join("") !== "", `script-missing: ${codeOf(page)}`)
          scripts.add(JSON.stringify(document.code))
        }
      })
    }
    check(scripts.size === 1, "script-varies")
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
