export type Locale = "en" | "pt-BR"
export type PageId = "home" | "about" | "experience" | "projects" | "contact"
type Localized<T> = Record<Locale, T>

export const PAGES: { id: PageId; locale: Locale; route: string }[] = [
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

export const routeOf = (id: PageId, locale: Locale): string =>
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

export const projectOf = (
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
export const createContent = (mark: string, projects?: Project[]) => {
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

export type Content = ReturnType<typeof createContent>
