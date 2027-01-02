import { renderScene } from "./scenes.mjs"

const ORIGIN = "https://alfredopetri.dev.br"
const PAGES = ["home", "about", "experience", "projects", "contact"]
const LOCALES = ["en", "pt-BR"]
const OG_LOCALE = { en: "en_US", "pt-BR": "pt_BR" }

// Runs before the stylesheet so a saved theme applies to the first paint. Without `data-theme`, the
// page follows the system. `data-scripted` shows the switch, which is useless without this script.
// Only a theme that differs from the system is saved. `unsaved` marks a choice the storage refused:
// it stays on the page, even when the page cache brings it back.
const THEME_SCRIPT = `(() => {
  const root = document.documentElement
  const system = matchMedia("(prefers-color-scheme: dark)")
  let mode = "system"
  let unsaved = false
  const isDark = () => mode === "dark" || (mode === "system" && system.matches)
  const load = () => {
    if (unsaved) return
    try {
      const saved = localStorage.getItem("theme")
      mode = saved === "light" || saved === "dark" ? saved : "system"
    } catch {}
  }
  const save = () => {
    try {
      if (mode === "system") localStorage.removeItem("theme")
      else localStorage.setItem("theme", mode)
      unsaved = false
    } catch {
      unsaved = true
    }
  }
  const sync = () =>
    document.getElementById("theme")?.setAttribute("aria-checked", String(isDark()))
  const apply = () => {
    if (mode === "system") delete root.dataset.theme
    else root.dataset.theme = mode
    root.style.colorScheme = mode === "system" ? "light dark" : mode
    sync()
  }
  const applyAtOnce = () => {
    root.dataset.switching = ""
    apply()
    void getComputedStyle(root).opacity
    requestAnimationFrame(() => delete root.dataset.switching)
  }
  load()
  apply()
  root.dataset.scripted = ""
  document.addEventListener("DOMContentLoaded", sync)
  document.addEventListener("click", ({ target }) => {
    if (!target.closest("#theme")) return
    const dark = !isDark()
    if (dark === system.matches) mode = "system"
    else mode = dark ? "dark" : "light"
    applyAtOnce()
    save()
  })
  system.addEventListener("change", () => {
    if (mode === "system") applyAtOnce()
  })
  addEventListener("pageshow", ({ persisted }) => {
    if (!persisted) return
    load()
    applyAtOnce()
  })
})()`

/**
 * @typedef {"nav" | "skip" | "language" | "dark" | "present" | "results" | "technologies"} UiKey
 */

/** @type {Record<"en" | "pt-BR", Record<UiKey, string>>} */
const UI = {
  en: {
    nav: "Main",
    skip: "Skip to content",
    language: "Language",
    dark: "Dark mode",
    present: "Present",
    results: "Results",
    technologies: "Technologies",
  },
  "pt-BR": {
    nav: "Principal",
    skip: "Pular para o conteúdo",
    language: "Idioma",
    dark: "Modo escuro",
    present: "Atual",
    results: "Resultados",
    technologies: "Tecnologias",
  },
}

const LANGUAGES = {
  en: { code: "EN", name: "English" },
  "pt-BR": { code: "PT-BR", name: "Português (Brasil)" },
}

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }

const esc = (value) => {
  if (value === undefined || value === null) throw new Error("Missing content value")
  return String(value).replace(/[&<>"']/g, (char) => ENTITIES[char])
}

const each = (items, render) => items.map(render).join("")

const externalHref = (value) => {
  if (!/^https:\/\/[^\s/\\]/i.test(value)) throw new Error("External links must use HTTPS")
  return esc(value)
}

const channelHref = ({ kind, url }) => {
  if (kind !== "email") return externalHref(url)
  if (!/^mailto:[\w.+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(url)) {
    throw new Error("E-mail links must have a single address")
  }
  return esc(url)
}

const internalHref = (value) => {
  if (!/^(?:#|\/(?![/\\]))[^\s\\]*$/.test(value)) {
    throw new Error("Internal links must be relative to the root")
  }
  return esc(value)
}

const linkHref = (value) => (/^[/#]/.test(value) ? internalHref(value) : externalHref(value))

const absolute = (route) => `${ORIGIN}${internalHref(route)}`

const jsonForScript = (value) => JSON.stringify(value).replace(/</g, "\\u003c")

const icon = (name, path) =>
  `<svg class="${name}" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`

const SUN = icon(
  "sun",
  "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"
)
const MOON = icon("moon", "M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z")
const ARROW = icon("arrow", "M7 17 17 7M8 7h9v9")
const CHANNEL_ICONS = {
  linkedin: icon("kind", "M12 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7ZM5 20a7 7 0 0 1 14 0"),
  github: icon("kind", "m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"),
  email: icon("kind", "M3 6h18v12H3ZM3 7l9 7 9-7"),
}

const cta = ({ label, href }) => `<a class="cta" href="${linkHref(href)}">${esc(label)}</a>`

const tags = (items, label) =>
  `<ul class="tags"${label ? ` aria-label="${esc(label)}"` : ""}>${each(items, (item) => `<li>${esc(item)}</li>`)}</ul>`

const hero = (page, title, lead) =>
  `<section class="hero"><h1 class="headline">${esc(title)}</h1>${lead ? `<p class="lead">${esc(lead)}</p>` : ""}${renderScene(page)}</section>`

const section = (title, body, action = "") =>
  `<section class="section"><div class="section-head"><h2>${esc(title)}</h2>${action}</div>${body}</section>`

const date = (value, locale) => {
  const [year, month] = value.split("-")
  const text = month
    ? new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(
        new Date(`${year}-${month}-01T00:00:00Z`)
      )
    : year
  return `<time datetime="${esc(value)}">${esc(text)}</time>`
}

const projectCards = (data, locale, heading, projects = data.projects) => {
  const { linkLabels } = data.pages.projects[locale]
  const cards = projects.filter(({ text }) => text[locale])
  return `<div class="grid">${each(cards, ({ id, stack, links, text }) => {
    const { title, description } = text[locale]
    const label = linkLabels?.[id]?.github
    const link =
      links?.github && label
        ? `<p><a href="${externalHref(links.github)}">${esc(label)}</a></p>`
        : ""
    return `<article class="card" id="${esc(id)}"><${heading}>${esc(title)}</${heading}><p>${esc(description)}</p>${tags(stack, UI[locale].technologies)}${link}</article>`
  })}</div>`
}

const renderHome = (data, locale) => {
  const profile = data.profile[locale]
  const copy = data.pages.home[locale]
  const roles = Object.entries(copy.experience.items)
  const highlights = data.projects
    .filter(({ featured, text }) => featured === true && Boolean(text[locale]))
    .slice(0, 3)
  const projects =
    highlights.length === 0
      ? ""
      : section(
          copy.projects.title,
          projectCards(data, locale, "h3", highlights),
          cta(copy.projects.cta)
        )
  const timeline = `<div class="timeline">${each(roles, ([id, { label, href }]) => {
    const summary = data.experience.find((item) => item.id === id)?.text[locale]?.summary
    return `<article class="entry"><h3><a href="${linkHref(href)}">${esc(label)}</a></h3><p>${esc(summary)}</p></article>`
  })}</div>`
  return [
    hero("home", profile.headline, profile.introduction),
    section(copy.specialties.title, tags(profile.specialties)),
    projects,
    section(copy.experience.title, timeline),
    `<section class="section"><p>${cta(copy.contact.cta)}</p></section>`,
  ].join("")
}

const renderAbout = (data, locale) => {
  const { biography, specialties } = data.profile[locale]
  return [
    hero("about", data.pages.about[locale].title),
    `<div class="prose">${each(biography, (paragraph) => `<p>${esc(paragraph)}</p>`)}</div>`,
    section(data.pages.home[locale].specialties.title, tags(specialties)),
  ].join("")
}

const renderExperience = (data, locale) => {
  const ui = UI[locale]
  const items = data.experience.filter(({ text }) => text[locale])
  const entries = each(items, ({ id, start, end, technologies, text }) => {
    const { organization, role, summary, results } = text[locale]
    const until = end ? date(end, locale) : ui.present
    return [
      `<article class="entry" id="${esc(id)}"><h2>${esc(role)}</h2><p>${esc(organization)}</p>`,
      `<p class="period">${date(start, locale)} – ${until}</p><p>${esc(summary)}</p>`,
      `<h3>${ui.results}</h3><ul>${each(results, (result) => `<li>${esc(result)}</li>`)}</ul>`,
      `<h3>${ui.technologies}</h3>${tags(technologies)}</article>`,
    ].join("")
  })
  return `${hero("experience", data.pages.experience[locale].title)}<div class="timeline">${entries}</div>`
}

const renderProjects = (data, locale) =>
  hero("projects", data.pages.projects[locale].title) + projectCards(data, locale, "h2")

/** What the visitor reads of the address, with a line break allowed after each slash. */
const address = (url) =>
  esc(url.replace(/^(?:https:\/\/(?:www\.)?|mailto:)/i, "").replace(/\/$/, "")).replaceAll(
    "/",
    "/<wbr>"
  )

const renderContact = (data, locale) => {
  const { title, copy, channelLabels } = data.pages.contact[locale]
  // The first channel is the highlighted one.
  const channels = (data.site.channels[locale] ?? []).toSorted(
    (a, b) => Number(b.kind === "linkedin") - Number(a.kind === "linkedin")
  )
  const list = each(channels, (channel) => {
    const { kind, url } = channel
    const arrow = kind === "email" ? "" : ARROW
    return `<li><a href="${channelHref(channel)}">${CHANNEL_ICONS[kind]}<span><strong>${esc(channelLabels[kind])}</strong> <small>${address(url)}</small></span>${arrow}</a></li>`
  })
  return [
    `<section class="hero"><h1 class="headline">${esc(title)}</h1><h2>${esc(copy.heading)}</h2>`,
    `<div class="talk"><p>${esc(copy.body)}</p><ul class="channels">${list}</ul></div>`,
    `${renderScene("contact")}</section>`,
  ].join("")
}

const RENDERERS = {
  home: renderHome,
  about: renderAbout,
  experience: renderExperience,
  projects: renderProjects,
  contact: renderContact,
}

const renderHead = (data, page, locale, { version, preview, font }) => {
  const { route, seo } = data.pages[page][locale]
  const other = LOCALES.find((candidate) => candidate !== locale)
  const title = esc(seo.title)
  const description = esc(seo.description)
  const canonical = absolute(route)
  const { jsonLd } = data.pages[page]
  const structured =
    (page === "home" || page === "about") &&
    jsonForScript({
      "@context": "https://schema.org",
      "@type": jsonLd["@type"],
      name: jsonLd.name,
      ...(page === "home" && { url: `${ORIGIN}${route}`, inLanguage: locale }),
    })
  return [
    `<meta charset="utf-8">`,
    `<script>${THEME_SCRIPT}</script>`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    `<meta name="version" content="${esc(version)}">`,
    preview && `<meta name="robots" content="noindex">`,
    `<link rel="canonical" href="${canonical}">`,
    ...LOCALES.map(
      (lang) =>
        `<link rel="alternate" hreflang="${lang}" href="${absolute(data.pages[page][lang].route)}">`
    ),
    `<link rel="alternate" hreflang="x-default" href="${absolute(data.pages[page].en.route)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${esc(data.pages.home.jsonLd.name)}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${canonical}">`,
    `<meta property="og:locale" content="${OG_LOCALE[locale]}">`,
    `<meta property="og:locale:alternate" content="${OG_LOCALE[other]}">`,
    `<meta name="twitter:card" content="summary">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<link rel="preload" href="${internalHref(font)}" as="font" type="font/woff2" crossorigin>`,
    `<link rel="stylesheet" href="/showcase.css">`,
    structured && `<script type="application/ld+json">${structured}</script>`,
  ]
    .filter(Boolean)
    .join("\n")
}

const languageChip = (data, page, locale) => {
  const items = each(LOCALES, (lang) => {
    const { code, name } = LANGUAGES[lang]
    if (lang === locale) return `<span aria-current="true">${code}</span>`
    return `<a href="${internalHref(data.pages[page][lang].route)}" hreflang="${lang}" lang="${lang}" aria-label="${code}: ${name}">${code}</a>`
  })
  return `<div class="language" role="group" aria-label="${UI[locale].language}">${items}</div>`
}

const themeSwitch = (ui) =>
  `<button type="button" class="theme" id="theme" role="switch" aria-checked="false" aria-label="${ui.dark}"><span class="track"><span class="thumb">${SUN}${MOON}</span></span></button>`

// The controls come before the menu so the language keeps its place in the focus order, whatever the
// length of the menu. The stylesheet puts them on the right.
const renderHeader = (data, page, locale) => {
  const ui = UI[locale]
  const links = each(PAGES, (id) => {
    const current = id === page ? ' aria-current="page"' : ""
    const { route, title } = data.pages[id][locale]
    return `<a href="${internalHref(route)}"${current}>${esc(title)}</a>`
  })
  return [
    `<header class="site-header"><div class="wrap bar">`,
    `<div class="controls">${languageChip(data, page, locale)}${themeSwitch(ui)}</div>`,
    `<nav aria-label="${ui.nav}">${links}</nav>`,
    `</div></header>`,
  ].join("\n")
}

export const renderPage = (data, page, locale, { version, preview, font }) => {
  if (!PAGES.includes(page)) throw new Error("Unknown page")
  if (!LOCALES.includes(locale)) throw new Error("Unknown locale")
  return `<!doctype html>
<html lang="${locale}">
<head>
${renderHead(data, page, locale, { version, preview, font })}
</head>
<body>
<a class="skip" href="#main">${UI[locale].skip}</a>
${renderHeader(data, page, locale)}
<main id="main" class="wrap" data-page="${page}" tabindex="-1">
${RENDERERS[page](data, locale)}
</main>
<footer><div class="wrap">${esc(data.pages.home.jsonLd.name)}</div></footer>
</body>
</html>
`
}
