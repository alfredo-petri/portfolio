import { describe, expect, it } from "vitest"

import type { Locale, RouteId, SitePages } from "@/i18n/routes"
import { type RenderedPage, renderPage } from "@/test/render"

import SeoHead from "./SeoHead.astro"
import SiteHeader from "./SiteHeader.astro"

const NONE: SitePages = {
  home: { en: "/", "pt-BR": "/pt-br" },
  about: {},
  experience: {},
  projects: {},
  blog: {},
  contact: {},
}

/** English has three pages besides the home and Portuguese only one. */
const UNEVEN: SitePages = {
  ...NONE,
  about: { en: "/about", "pt-BR": "/pt-br/sobre" },
  experience: { en: "/experience" },
  contact: { en: "/contact" },
}

const header = (locale: Locale, routeId: RouteId, pages: SitePages) =>
  renderPage(SiteHeader, "/", { locale, routeId, pages })

const linksOf = (document: RenderedPage) =>
  [...document.querySelectorAll("a[href], button")].map((link) => ({
    href: link.getAttribute("href"),
    name: link.getAttribute("aria-label") ?? link.textContent?.trim(),
    language: link.getAttribute("hreflang"),
  }))

describe("navigation (RG2, CA-02)", () => {
  it("shows the home alone while no other page is published", async () => {
    const document = await header("en", "home", NONE)
    expect(document.querySelectorAll("nav")).toHaveLength(1)
    expect(linksOf(document).map(({ href }) => href)).toEqual(["/pt-br", "/"])
  })

  it("lists only the pages published in the language and marks the current one", async () => {
    const english = await header("en", "experience", UNEVEN)
    expect(linksOf(english).map(({ href, name }) => [href, name])).toEqual([
      ["/pt-br", "PT-BR: página inicial, Português (Brasil)"],
      ["/", "Home"],
      ["/about", "About"],
      ["/experience", "Experience"],
      ["/contact", "Contact"],
    ])
    const current = [...english.querySelectorAll("nav [aria-current]")]
    expect(
      current.map((link) => [link.getAttribute("href"), link.getAttribute("aria-current")])
    ).toEqual([["/experience", "page"]])

    const portuguese = await header("pt-BR", "about", UNEVEN)
    expect(linksOf(portuguese).map(({ href }) => href)).toEqual([
      "/about",
      "/pt-br",
      "/pt-br/sobre",
    ])
  })

  it("names each navigation region", async () => {
    const names = [...(await header("en", "about", UNEVEN)).querySelectorAll("nav")].map((nav) =>
      nav.getAttribute("aria-label")
    )
    expect(names).toEqual(["Main"])
  })

  it("keeps the switcher at the same position with uneven menus, without tabindex", async () => {
    for (const routeId of ["home", "about", "experience", "contact"] as const) {
      for (const locale of ["en", "pt-BR"] as const) {
        const document = await header(locale, routeId, UNEVEN)
        const position = linksOf(document).findIndex(({ language }) => language !== null)
        expect(position, `${locale} ${routeId}`).toBe(0)
        expect(document.querySelector("[tabindex]")).toBeNull()
      }
    }
  })
})

describe("header without the name of the site (RG3, CA-34)", () => {
  it("puts the controls before the only menu, and leads home only from the menu", async () => {
    for (const locale of ["en", "pt-BR"] as const) {
      const document = await header(locale, "about", UNEVEN)
      const group = document.querySelector("header [role=group]")
      const menu = document.querySelector("header nav")
      expect(group && menu && group.compareDocumentPosition(menu) & 4, locale).toBe(4)
      const home = NONE.home[locale] ?? ""
      const homes = [...document.querySelectorAll(`header a[href="${home}"]`)]
      expect(homes.map((link) => link.closest("nav") !== null)).toEqual([true])
      expect(document.querySelector("header")?.textContent).not.toContain("Alfredo")
    }
  })
})

describe("language switcher (RG3, CA-02)", () => {
  const switcher = async (locale: Locale, routeId: RouteId, pages: SitePages) => {
    const document = await header(locale, routeId, pages)
    const link = document.querySelector("a[hreflang]")
    return {
      href: link?.getAttribute("href"),
      hreflang: link?.getAttribute("hreflang"),
      lang: link?.getAttribute("lang"),
      text: link?.textContent?.trim(),
      name: link?.getAttribute("aria-label"),
      warning: document.querySelector("header p")?.textContent?.trim(),
      described: link?.getAttribute("aria-describedby") ?? undefined,
    }
  }

  it("leads to the equivalent page by ID, without a warning", async () => {
    expect(await switcher("en", "about", UNEVEN)).toEqual({
      href: "/pt-br/sobre",
      hreflang: "pt-BR",
      lang: "pt-BR",
      text: "PT-BR",
      name: "PT-BR: Português (Brasil)",
      warning: undefined,
      described: undefined,
    })
  })

  it("names the other home as the destination and warns that there is no translation", async () => {
    expect(await switcher("en", "contact", UNEVEN)).toEqual({
      href: "/pt-br",
      hreflang: "pt-BR",
      lang: "pt-BR",
      text: "PT-BR: página inicial",
      name: "PT-BR: página inicial, Português (Brasil)",
      warning: "This page is not available in Portuguese.",
      described: "language-warning",
    })
    const onlyPortuguese = { ...NONE, projects: { "pt-BR": "/pt-br/projetos" } }
    expect(await switcher("pt-BR", "projects", onlyPortuguese)).toEqual({
      href: "/",
      hreflang: "en",
      lang: "en",
      text: "EN: home page",
      name: "EN: home page, English",
      warning: "Esta página não está disponível em inglês.",
      described: "language-warning",
    })
  })

  it("keeps EN before PT-BR and makes a link only of the other language", async () => {
    const segments = async (locale: Locale) => {
      const group = (await header(locale, "home", NONE)).querySelector("header [role=group]")
      return {
        label: group?.getAttribute("aria-label"),
        segments: [...(group?.children ?? [])].map((child) => [
          child.tagName,
          child.textContent?.trim(),
          child.getAttribute("aria-current"),
        ]),
      }
    }
    expect(await segments("en")).toEqual({
      label: "Language",
      segments: [
        ["SPAN", "EN", "true"],
        ["A", "PT-BR", null],
      ],
    })
    expect(await segments("pt-BR")).toEqual({
      label: "Idioma",
      segments: [
        ["A", "EN", null],
        ["SPAN", "PT-BR", "true"],
      ],
    })
  })
})

describe("page metadata (RX1, RX2, CA-01, CA-42)", () => {
  const head = (props: Record<string, unknown>) =>
    renderPage(SeoHead, "/", {
      ...{ locale: "en", routeId: "about", equivalents: {} },
      ...{ title: "A page", description: "Of this page.", siteName: "A site" },
      ...props,
    })
  const metas = (document: RenderedPage, selector: string) =>
    [...document.querySelectorAll(selector)].map((meta) => meta.getAttribute("content"))

  it("declares its own canonical and no Portuguese version when there is none", async () => {
    const document = await head({ equivalents: { en: "/about" } })
    expect(document.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(
      "https://alfredopetri.dev.br/about"
    )
    expect(
      [...document.querySelectorAll('link[rel="alternate"]')].map((link) => [
        link.getAttribute("hreflang"),
        link.getAttribute("href"),
      ])
    ).toEqual([
      ["en", "https://alfredopetri.dev.br/about"],
      ["x-default", "https://alfredopetri.dev.br/about"],
    ])
    expect(metas(document, 'meta[property="og:locale:alternate"]')).toEqual([])
  })

  it("keeps the website description for the home only", async () => {
    const jsonLd = 'script[type="application/ld+json"]'
    expect((await head({ routeId: "home" })).querySelector(jsonLd)).not.toBeNull()
    expect((await head({})).querySelector(jsonLd)).toBeNull()
  })

  it("tells the title of the page apart from the name of the site", async () => {
    const document = await head({ routeId: "home" })
    expect(document.querySelector("title")?.textContent).toBe("A page")
    expect(metas(document, 'meta[property="og:title"]')).toEqual(["A page"])
    expect(metas(document, 'meta[name="twitter:title"]')).toEqual(["A page"])
    expect(metas(document, 'meta[property="og:site_name"]')).toEqual(["A site"])
    const jsonLd = document.querySelector('script[type="application/ld+json"]')?.textContent
    expect(JSON.parse(jsonLd ?? "{}")).toMatchObject({ "@type": "WebSite", name: "A site" })
    for (const name of [
      'name="description',
      'property="og:description',
      'name="twitter:description',
    ]) {
      expect(metas(document, `meta[${name}"]`), name).toEqual(["Of this page."])
    }
  })

  it("describes the social image in every place where it appears", async () => {
    const image = { url: "https://media.example.com/site/share.webp", alt: 'A "quoted" cover' }
    const document = await head({ routeId: "home", image })
    expect(metas(document, 'meta[property="og:image"]')).toEqual([image.url])
    expect(metas(document, 'meta[property="og:image:alt"]')).toEqual([image.alt])
    expect(metas(document, 'meta[name="twitter:image"]')).toEqual([image.url])
    expect(metas(document, 'meta[name="twitter:image:alt"]')).toEqual([image.alt])
    const jsonLd = document.querySelector('script[type="application/ld+json"]')?.textContent
    expect(JSON.parse(jsonLd ?? "{}")).toMatchObject({ "@type": "WebSite", image: image.url })
  })

  it("omits every image tag without an image", async () => {
    const document = await head({ routeId: "home" })
    expect(document.querySelectorAll('meta[property^="og:image"]')).toHaveLength(0)
    expect(document.querySelectorAll('meta[name^="twitter:image"]')).toHaveLength(0)
    const jsonLd = document.querySelector('script[type="application/ld+json"]')?.textContent
    expect(JSON.parse(jsonLd ?? "{}")).not.toHaveProperty("image")
  })
})
