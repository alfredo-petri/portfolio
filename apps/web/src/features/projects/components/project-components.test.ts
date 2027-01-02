import { Window } from "happy-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { type Locale, localizePath } from "@/i18n/routes"
import { renderPage } from "@/test/render"

import type { ProjectShowcaseLabels } from "../labels"
import { mountProjectFilter } from "../project-filter"
import type { ProjectView } from "../projects"
import ProjectCard from "./ProjectCard.astro"
import ProjectGrid from "./ProjectGrid.astro"
import ProjectShowcase from "./ProjectShowcase.astro"

const LABELS: ProjectShowcaseLabels = {
  card: {
    featured: "Featured",
    stack: "Technologies",
    types: { web: "Web", mobile: "Mobile", api: "API", library: "Library", other: "Other" },
  },
  filter: "Technology",
  allTechnologies: "All technologies",
  count: "Projects shown: {shown} of {total}",
  noResults: "No project uses this technology.",
  clear: "Show all projects",
  onlyInOther: "Projects only in Portuguese: {count}.",
  seeOther: "See the Portuguese list",
}

const project = (id: string, overrides: Partial<ProjectView> = {}): ProjectView => ({
  id,
  title: `Title ${id}`,
  description: `About ${id}.`,
  type: "web",
  stack: ["Example DB"],
  featured: false,
  links: [],
  ...overrides,
})

const LIVE = { kind: "live", href: "https://example.com/live", label: "Open project" } as const
const CODE = { kind: "github", href: "https://example.com/code", label: "Source code" } as const

const PROJECTS = [
  project("alpha", { stack: ["Example DB", "C++"] }),
  project("beta", { stack: ["Example UI"], featured: true, links: [LIVE, CODE] }),
  project("gamma", { stack: ["Example DB", "Example UI"] }),
]

const card = async (view: ProjectView, headingLevel: 2 | 3 = 2) =>
  (
    await renderPage(ProjectCard, "/", { project: view, labels: LABELS.card, headingLevel })
  ).querySelector("article")

const showcase = (
  projects: readonly ProjectView[],
  props: { locale?: Locale; exclusiveToOther?: number; labels?: ProjectShowcaseLabels } = {}
) =>
  renderPage(ProjectShowcase, localizePath("projects", props.locale ?? "en"), {
    locale: "en",
    exclusiveToOther: 0,
    labels: LABELS,
    ...props,
    projects,
  })

describe("project card (RP1, RA1, CA-10)", () => {
  it("shows the project under a heading of the level that the page asks for", async () => {
    const article = await card(project("alpha", { type: "api", stack: ["Example DB", "C++"] }))
    expect(article?.querySelector("h2")?.textContent?.trim()).toBe("Title alpha")
    expect(article?.textContent).toContain("About alpha.")
    expect(article?.textContent).toContain("API")
    const stack = article?.querySelector('ul[aria-label="Technologies"]')
    expect([...(stack?.children ?? [])].map((item) => item.textContent?.trim())).toEqual([
      "Example DB",
      "C++",
    ])
    const onHome = await card(project("alpha"), 3)
    expect(onHome?.querySelector("h3")?.textContent?.trim()).toBe("Title alpha")
    expect(onHome?.querySelector("h2")).toBeNull()
  })

  it("leaves nothing in the place of absent links", async () => {
    const article = await card(project("alpha"))
    expect(article?.querySelector("h2")).not.toBeNull()
    expect(article?.querySelectorAll("a, button, [data-project-links]")).toHaveLength(0)
  })

  it("gives each link its own text and the project that it belongs to", async () => {
    const article = await card(project("beta", { links: [LIVE, CODE] }))
    const links = [...(article?.querySelectorAll("a") ?? [])].map((link) => {
      const parts = (link.getAttribute("aria-labelledby") ?? "").split(" ")
      const name = parts.map((id) => article?.querySelector(`#${id}`)?.textContent?.trim())
      return [link.getAttribute("href"), link.textContent?.trim(), name.join(" ")]
    })
    expect(links).toEqual([
      [LIVE.href, "Open project", "Open project Title beta"],
      [CODE.href, "Source code", "Source code Title beta"],
    ])
  })

  it("says in text which project is featured", async () => {
    expect((await card(project("alpha")))?.textContent).not.toContain("Featured")
    const featured = await card(project("beta", { featured: true }))
    expect(featured?.querySelector("h2")).not.toBeNull()
    expect(featured?.textContent).toContain("Featured")
  })
})

describe("project grid (RP1)", () => {
  it("keeps the given order, without a limit and without the filter", async () => {
    const views = ["delta", "alpha", "echo", "bravo", "foxtrot"].map((id) =>
      project(id, { featured: id === "bravo" })
    )
    const document = await renderPage(ProjectGrid, "/", {
      projects: views,
      labels: LABELS.card,
      headingLevel: 3,
    })
    const titles = [...document.querySelectorAll("li > article h3")]
    expect(titles.map((title) => title.textContent?.trim())).toEqual(
      views.map(({ title }) => title)
    )
    expect(document.querySelectorAll("select, button, script")).toHaveLength(0)
  })
})

describe("project anchors in the rendered HTML", () => {
  it.each(["en", "pt-BR"] as const)("keeps unique targets in %s", async (locale) => {
    const fixedIds = [
      "main",
      "language-warning",
      "project-technology",
      "home-specialties",
      "home-projects",
      "home-experiences",
      "home-contact",
    ]
    const publicIds = [
      "anchor-example",
      "project-title-anchor-example",
      "project-live-anchor-example",
      "project-github-anchor-example",
    ]
    const views = [...fixedIds, ...publicIds].map((id) => project(id, { links: [LIVE, CODE] }))
    const list = await showcase(views, { locale })
    const home = await renderPage(ProjectGrid, localizePath("home", locale), {
      projects: views,
      labels: LABELS.card,
      headingLevel: 3,
    })

    expect(list.getElementById("project-technology")?.tagName).toBe("SELECT")
    expect(list.querySelector('label[for="project-technology"]')?.textContent?.trim()).toBe(
      "Technology"
    )
    for (const { document, heading } of [
      { document: list, heading: "h2" },
      { document: home, heading: "h3" },
    ]) {
      const articles = [...document.querySelectorAll("article")]
      expect(articles.map(({ id }) => id)).toEqual([
        ...fixedIds.map((id) => `project--${id}`),
        ...publicIds,
      ])
      const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id)
      expect(new Set(ids).size).toBe(ids.length)

      for (const article of articles) {
        const title = article.querySelector(heading)
        expect(title).not.toBeNull()
        const links = [...article.querySelectorAll("a")]
        expect(links).toHaveLength(2)
        for (const link of links) {
          expect(link.getAttribute("aria-labelledby")).toBe(`${link.id} ${title?.id}`)
          expect(document.getElementById(link.id)).toBe(link)
          expect(document.getElementById(title?.id ?? "")).toBe(title)
        }
      }
    }
  })
})

describe("project list before the script (RP2, RP4, CA-10)", () => {
  it("shows every project and keeps the filter out of reach", async () => {
    const document = await showcase(PROJECTS)
    expect(document.querySelectorAll("li > article")).toHaveLength(3)
    expect(document.querySelectorAll("li[hidden]")).toHaveLength(0)
    expect(document.querySelector("select")?.closest("[inert]")).not.toBeNull()
    expect(document.querySelector("button")?.closest("[hidden]")).not.toBeNull()
    expect(document.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe(
      "Projects shown: 3 of 3"
    )
  })

  it("loads one script of its own, without any text of the projects", async () => {
    const scripts = [...(await showcase(PROJECTS)).querySelectorAll("script")]
    expect(scripts).toHaveLength(1)
    expect(scripts[0]?.getAttribute("type")).toBe("module")
    expect(scripts[0]?.outerHTML).not.toMatch(/alpha|beta|gamma|Example/)
  })

  it("offers each technology once, after the option without a filter", async () => {
    const document = await showcase(PROJECTS)
    const options = [...document.querySelectorAll("option")]
    expect(options.map((option) => [option.getAttribute("value"), option.textContent])).toEqual([
      ["", "All technologies"],
      ["C++", "C++"],
      ["Example DB", "Example DB"],
      ["Example UI", "Example UI"],
    ])
    const select = document.querySelector("select")
    expect(document.querySelector(`label[for="${select?.id}"]`)?.textContent?.trim()).toBe(
      "Technology"
    )
  })

  it("tells how many exist only in the other language and leads to that list", async () => {
    const lineOf = async (locale: Locale, exclusiveToOther: number) => {
      const link = (await showcase(PROJECTS, { locale, exclusiveToOther })).querySelector(
        "a[hreflang]"
      )
      return link && [link.getAttribute("href"), link.getAttribute("hreflang"), link.parentElement]
    }
    const [href, language, line] = (await lineOf("en", 2)) ?? []
    expect([href, language]).toEqual(["/pt-br/projetos", "pt-BR"])
    expect(line).toHaveProperty(
      "textContent",
      expect.stringMatching(/Projects only in Portuguese: 2\.\s+See the Portuguese list/)
    )
    expect((await lineOf("pt-BR", 1))?.slice(0, 2)).toEqual(["/projects", "en"])
    expect(await lineOf("en", 0)).toBeNull()
  })

  it("keeps the smallest target of every link, even with a short text (RA2)", async () => {
    const short = project("alpha", {
      links: [
        { ...LIVE, label: "Ir" },
        { ...CODE, label: "Ir" },
      ],
    })
    const document = await showcase([short], {
      exclusiveToOther: 1,
      labels: { ...LABELS, seeOther: "Ir" },
    })
    const links = [...document.querySelectorAll("a")]
    expect(links.map((link) => link.textContent?.trim())).toEqual(["Ir", "Ir", "Ir"])

    // Happy DOM has no layout: only the classes tell the size, which a plain inline link ignores.
    for (const link of links) {
      const classes = [...link.classList.values()]
      expect(classes).toEqual(expect.arrayContaining(["min-h-6", "min-w-6"]))
      expect(classes.some((name) => ["inline-flex", "inline-block"].includes(name))).toBe(true)
    }
  })

  it("keeps the art out of the reading, the focus and the grid", async () => {
    const document = await showcase(PROJECTS)
    const art = document.querySelector("svg")
    expect(art?.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(art?.closest("ul")).toBeNull()
    expect(art?.querySelector("a, text, title, [tabindex]")).toBeNull()
  })
})

describe("filter in the browser (RP2, RP3, RX6, CA-10)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** The script runs over the HTML that Astro rendered, in a browser window of its own. */
  const open = async (
    suffix: string,
    projects: readonly ProjectView[] = PROJECTS,
    locale: Locale = "en"
  ) => {
    const html = (await showcase(projects, { locale })).body.innerHTML
    const window = new Window({
      url: `https://example.com${localizePath("projects", locale)}${suffix}`,
    })
    window.document.body.innerHTML = html
    vi.stubGlobal("window", window)
    vi.stubGlobal("document", window.document)
    const { document } = window
    const arrivalText = document.querySelector('[aria-live="polite"]')?.firstChild
    mountProjectFilter()

    const select = document.querySelector("select")
    const clear = document.querySelector("button")
    if (!select || !clear) throw new Error("The list has no filter")
    return {
      window,
      arrivalText,
      select,
      clear,
      choose: (technology: string) => {
        select.value = technology
        select.dispatchEvent(new window.Event("change", { bubbles: true }))
      },
      state: () => ({
        search: window.location.search,
        shown: [...document.querySelectorAll("li:not([hidden]) > article h2")].map((title) =>
          title.textContent?.trim().replace("Title ", "")
        ),
        count: document.querySelector('[aria-live="polite"]')?.textContent?.trim(),
        empty: clear.closest("[hidden]") === null,
      }),
    }
  }

  const ALL = {
    search: "",
    shown: ["alpha", "beta", "gamma"],
    count: "Projects shown: 3 of 3",
    empty: false,
  }

  it("becomes available and starts with every project", async () => {
    const { select, state } = await open("")
    expect(select.closest("[inert]")).toBeNull()
    expect(select.value).toBe("")
    expect(state()).toEqual(ALL)
  })

  it("announces nothing on arrival when the count is the one of the page", async () => {
    const { window, arrivalText } = await open("")
    expect(arrivalText?.textContent?.trim()).toBe(ALL.count)
    const live = window.document.querySelector('[aria-live="polite"]')
    expect(live?.firstChild === arrivalText).toBe(true)
  })

  it("filters, announces the count and changes the address without loading a page", async () => {
    const { window, choose, state } = await open("?utm=x")
    const { document } = window
    choose("C++")
    expect(state()).toEqual({
      search: "?utm=x&tech=C%2B%2B",
      shown: ["alpha"],
      count: "Projects shown: 1 of 3 · C++",
      empty: false,
    })
    choose("Example UI")
    expect(state()).toMatchObject({ search: "?utm=x&tech=Example+UI", shown: ["beta", "gamma"] })
    choose("")
    expect(state()).toEqual({ ...ALL, search: "?utm=x" })
    expect(window.document).toBe(document)
  })

  it("opens a shared address already filtered, without a new history entry", async () => {
    const { window, select, state } = await open("?tech=Example+UI")
    expect(select.value).toBe("Example UI")
    expect(state()).toMatchObject({
      shown: ["beta", "gamma"],
      count: "Projects shown: 2 of 3 · Example UI",
    })
    expect(window.history.length).toBe(1)
  })

  it("goes back and forward through the choices", async () => {
    const { window, select, choose, state } = await open("")
    choose("Example DB")
    choose("C++")
    window.history.back()
    await window.happyDOM.waitUntilComplete()
    expect(select.value).toBe("Example DB")
    expect(state()).toMatchObject({ search: "?tech=Example+DB", shown: ["alpha", "gamma"] })
    window.history.back()
    await window.happyDOM.waitUntilComplete()
    expect(select.value).toBe("")
    expect(state()).toEqual(ALL)
    window.history.forward()
    await window.happyDOM.waitUntilComplete()
    expect(state()).toMatchObject({ search: "?tech=Example+DB", shown: ["alpha", "gamma"] })
  })

  it("explains an unknown technology and clears it from the keyboard position", async () => {
    for (const search of ["?tech=nothing", "?tech=example+db", "?tech=%3Cimg%3E"]) {
      const { window, select, clear, state } = await open(search)
      expect(state(), search).toEqual({
        search,
        shown: [],
        count: "Projects shown: 0 of 3",
        empty: true,
      })
      expect(select.selectedIndex).toBe(-1)
      clear.focus()
      clear.click()
      expect(state()).toEqual(ALL)
      expect(select.value).toBe("")
      expect(window.document.activeElement).toBe(select)
    }
  })

  it("tells one technology from another with the same count, in both directions", async () => {
    const { window, select, choose, state } = await open("")
    const back = "Projects shown: 2 of 3 · Example DB"
    const next = "Projects shown: 2 of 3 · Example UI"
    select.focus()
    choose("Example DB")
    expect(state()).toMatchObject({ shown: ["alpha", "gamma"], count: back })
    choose("Example UI")
    expect(state()).toMatchObject({ shown: ["beta", "gamma"], count: next })
    choose("Example DB")
    expect(state().count).toBe(back)
    window.history.back()
    await window.happyDOM.waitUntilComplete()
    expect(state().count).toBe(next)
    window.history.forward()
    await window.happyDOM.waitUntilComplete()
    expect(state().count).toBe(back)
    choose("")
    expect(state().count).toBe(ALL.count)
    expect(window.document.activeElement === select).toBe(true)
  })

  it("shows a long technology in full, inside the width of the page (RA5)", async () => {
    const long = "W".repeat(80)
    const { window, select, choose, state } = await open("", [project("alpha", { stack: [long] })])
    choose(long)
    expect(state().count).toBe(`Projects shown: 1 of 1 · ${long}`)
    expect(select.selectedOptions[0]?.textContent).toBe(long)

    // Happy DOM has no layout: only the classes tell that a long word breaks in its place.
    const { document } = window
    const classesOf = (selector: string) => [
      ...(document.querySelector(selector)?.classList.values() ?? []),
    ]
    expect(classesOf("[data-project-showcase]")).toContain("grid-cols-1")
    expect(classesOf("[data-project-count]")).toEqual(
      expect.arrayContaining(["min-w-0", "max-w-full", "wrap-anywhere"])
    )
    expect(classesOf("[data-project-controls]")).toEqual(
      expect.arrayContaining(["grid-cols-1", "w-full", "min-w-0"])
    )
    expect(classesOf("select")).toEqual(expect.arrayContaining(["w-full", "min-w-0"]))
  })

  describe("focus when the history changes the list (RA2, CA-34)", () => {
    const LINKED = PROJECTS.map((view) => ({ ...view, links: [LIVE] }))

    /** Starts at one address, chooses a technology and offers the steps of the history. */
    const visit = async (search: string, technology: string) => {
      const list = await open(search, LINKED)
      list.choose(technology)
      const { document, history, happyDOM } = list.window
      const travel = async (step: "back" | "forward") => {
        history[step]()
        await happyDOM.waitUntilComplete()
      }
      const focusLink = (id: string) => {
        const link = document.getElementById(id)?.querySelector("a")
        link?.focus()
        expect(document.activeElement).toBe(link)
      }
      return { ...list, document, travel, focusLink }
    }

    it("goes to the filter when the project in focus leaves, back or forward", async () => {
      const back = await visit("?tech=C%2B%2B", "Example UI")
      back.focusLink("beta")
      await back.travel("back")
      expect(back.state().shown).toEqual(["alpha"])
      expect(back.document.activeElement?.id).toBe(back.select.id)

      const forward = await visit("", "Example DB")
      await forward.travel("back")
      forward.focusLink("beta")
      await forward.travel("forward")
      expect(forward.state().shown).toEqual(["alpha", "gamma"])
      expect(forward.document.activeElement?.id).toBe(forward.select.id)
    })

    it("stays on a project that is still in the list", async () => {
      const { document, travel, focusLink, state } = await visit("?tech=Example+DB", "Example UI")
      focusLink("gamma")
      await travel("back")
      expect(state().shown).toEqual(["alpha", "gamma"])
      expect(document.activeElement).toBe(document.getElementById("gamma")?.querySelector("a"))
    })

    it.each([
      { locale: "en", id: "anchor-example", fragment: "#anchor-example" },
      { locale: "pt-BR", id: "main", fragment: "#project--main" },
    ] as const)("preserves $fragment in the filter history ($locale)", async (fixture) => {
      const { locale, id, fragment } = fixture
      const { window, select, choose } = await open(
        `?tech=Example+UI${fragment}`,
        [project(id, { stack: ["Example UI"], links: [LIVE] }), project("unrelated-example")],
        locale
      )
      const { document, location, history, happyDOM } = window
      const target = document.getElementById(fragment.slice(1))
      expect(target?.tagName).toBe("ARTICLE")
      expect(target?.closest("[hidden]")).toBeNull()
      target?.querySelector("a")?.focus()

      choose("Example DB")
      expect(`${location.search}${location.hash}`).toBe(`?tech=Example+DB${fragment}`)
      expect(target?.closest("li")?.hasAttribute("hidden")).toBe(true)
      expect(document.activeElement).toBe(select)

      history.back()
      await happyDOM.waitUntilComplete()
      expect(`${location.search}${location.hash}`).toBe(`?tech=Example+UI${fragment}`)
      expect(target?.closest("[hidden]")).toBeNull()

      history.forward()
      await happyDOM.waitUntilComplete()
      expect(`${location.search}${location.hash}`).toBe(`?tech=Example+DB${fragment}`)
      expect(target?.closest("li")?.hasAttribute("hidden")).toBe(true)
    })

    it("stays outside the grid, or nowhere", async () => {
      const { document, travel, state } = await visit("?tech=C%2B%2B", "Example UI")
      await travel("back")
      expect(document.activeElement === document.body).toBe(true)
      const other = document.createElement("button")
      document.body.append(other)
      other.focus()
      await travel("forward")
      expect(state().shown).toEqual(["beta", "gamma"])
      expect(document.activeElement === other).toBe(true)
    })

    it("stays on the button to clear while there is no result, and leaves with it", async () => {
      const { window, document, clear, select, travel, state } = await visit("", "C++")
      window.history.pushState(null, "", "?tech=first")
      window.history.pushState(null, "", "?tech=second")
      await travel("back")
      clear.focus()
      await travel("forward")
      expect(state()).toMatchObject({ search: "?tech=second", shown: [], empty: true })
      expect(document.activeElement === clear).toBe(true)
      await travel("back")
      await travel("back")
      expect(state()).toMatchObject({ shown: ["alpha"], empty: false })
      expect(document.activeElement === select).toBe(true)
    })
  })

  it("does nothing on a page without the list", () => {
    const window = new Window({ url: "https://example.com/" })
    vi.stubGlobal("window", window)
    vi.stubGlobal("document", window.document)
    expect(mountProjectFilter).not.toThrow()
  })
})
