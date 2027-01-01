// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"
import { coverStorage, refuseStorage } from "@/test/storage"

import {
  applyTheme,
  choosePreference,
  initTheme,
  pagePreference,
  parsePreference,
  resolveTheme,
  THEME_HYDRATED_EVENT,
  THEME_STORAGE_KEY,
} from "./theme"

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.className = ""
  document.documentElement.style.colorScheme = ""
  delete document.documentElement.dataset.themePreference
})

afterEach(() => {
  // Ends what each head script left listening.
  document.dispatchEvent(new Event(THEME_HYDRATED_EVENT))
  vi.restoreAllMocks()
})

describe("theme preference", () => {
  it("keeps the key and values used by the prototype", () => {
    expect(THEME_STORAGE_KEY).toBe("theme")
    expect(["light", "dark", "system"].map(parsePreference)).toEqual(["light", "dark", "system"])
  })

  it("treats a missing or invalid value as system", () => {
    expect(parsePreference(null)).toBe("system")
    expect(parsePreference("sepia")).toBe("system")
  })

  it("follows the system only when the preference is system", () => {
    expect(resolveTheme("system", true)).toBe("dark")
    expect(resolveTheme("system", false)).toBe("light")
    expect(resolveTheme("light", true)).toBe("light")
  })
})

describe("choosePreference", () => {
  it("is a choice only when the theme differs from the system", () => {
    expect(choosePreference("dark", false)).toBe("dark")
    expect(choosePreference("light", true)).toBe("light")
    expect(choosePreference("dark", true)).toBe("system")
    expect(choosePreference("light", false)).toBe("system")
  })
})

describe("applyTheme", () => {
  it("sets the dark class and color scheme on the root element", () => {
    applyTheme(document.documentElement, "dark", "system")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.style.colorScheme).toBe("dark")
    expect(document.documentElement.dataset.themePreference).toBe("system")
    expect(pagePreference(document.documentElement)).toBe("system")

    applyTheme(document.documentElement, "light", "light")
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.style.colorScheme).toBe("light")
    expect(document.documentElement.dataset.themePreference).toBe("light")
    expect(pagePreference(document.documentElement)).toBe("light")
  })
})

describe("initTheme (inline script)", () => {
  it("applies a saved dark preference before the islands load", () => {
    mockSystemDark(false)
    window.localStorage.setItem("theme", "dark")
    initTheme("theme")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })

  it.each([
    { saved: null, systemDark: true, dark: true, preference: "system" },
    { saved: "sepia", systemDark: false, dark: false, preference: "system" },
    { saved: "system", systemDark: true, dark: true, preference: "system" },
    { saved: "light", systemDark: true, dark: false, preference: "light" },
    { saved: "dark", systemDark: false, dark: true, preference: "dark" },
  ])(
    "marks $preference before the first paint when $saved is saved",
    ({ saved, systemDark, dark, preference }) => {
      mockSystemDark(systemDark)
      if (saved) window.localStorage.setItem("theme", saved)
      initTheme("theme")
      const root = document.documentElement
      expect(root.classList.contains("dark")).toBe(dark)
      expect(root.style.colorScheme).toBe(dark ? "dark" : "light")
      expect(root.dataset.themePreference).toBe(preference)
    }
  )

  it("falls back to the system when storage is blocked", () => {
    mockSystemDark(true)
    const denied = coverStorage({ getItem: refuseStorage })
    expect(() => initTheme("theme")).not.toThrow()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.dataset.themePreference).toBe("system")
    expect(denied).toHaveBeenCalled()
  })

  describe("switch of the server markup", () => {
    const SWITCH = '<button role="switch" aria-checked="false"></button>'
    let controls: HTMLDivElement

    const parse = () => {
      controls.innerHTML = `<astro-island ssr>${SWITCH}</astro-island>`
      document.body.append(controls)
    }
    const toggle = () => controls.querySelector('[role="switch"]')
    const checked = () => toggle()?.getAttribute("aria-checked")
    const endParsing = () => document.dispatchEvent(new Event("DOMContentLoaded"))
    /** Adds a node and leaves time for an observer that is still connected to see it. */
    const settle = async () => {
      document.body.append(document.createElement("i"))
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const shown = () => {
      const root = document.documentElement
      return [root.classList.contains("dark"), root.style.colorScheme, root.dataset.themePreference]
    }
    const blockers = () =>
      [...document.head.querySelectorAll("style")].filter((style) =>
        style.textContent?.includes("transition:none")
      )
    /** What the browser sends when a page appears, `persisted` if it comes from the page cache. */
    const showPage = (persisted = true) =>
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }))

    beforeEach(() => {
      controls = document.createElement("div")
      controls.dataset.themeControls = ""
    })

    afterEach(() => {
      endParsing()
      document.body.replaceChildren()
      blockers().forEach((style) => style.remove())
    })

    it.each([
      { saved: null, systemDark: false, expected: "false" },
      { saved: null, systemDark: true, expected: "true" },
      { saved: "dark", systemDark: false, expected: "true" },
      { saved: "light", systemDark: true, expected: "false" },
    ])(
      "tells the real state when $saved is saved (system dark: $systemDark) and then stops",
      async ({ saved, systemDark, expected }) => {
        mockSystemDark(systemDark)
        if (saved) window.localStorage.setItem("theme", saved)
        initTheme("theme")
        parse()
        await vi.waitFor(() => expect(checked()).toBe(expected))
        await settle()

        toggle()?.setAttribute("aria-checked", "changed")
        await settle()
        endParsing()
        expect(checked()).toBe("changed")
      }
    )

    it("finds a switch that comes in a later piece of the document", async () => {
      mockSystemDark(true)
      initTheme("theme")
      document.body.append(controls)
      await settle()
      controls.insertAdjacentHTML("beforeend", SWITCH)
      await vi.waitFor(() => expect(checked()).toBe("true"))
    })

    it("stops at the end of a document without controls", async () => {
      mockSystemDark(true)
      initTheme("theme")
      endParsing()
      parse()
      await settle()
      expect(checked()).toBe("false")
    })

    it("follows the system while the island is held, without CSS transitions", () => {
      const frames: FrameRequestCallback[] = []
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => frames.push(frame))
      const system = mockSystemDark(false)
      initTheme("theme")
      parse()
      endParsing()
      expect(blockers()).toHaveLength(0)

      system.setSystemDark(true)
      expect(shown()).toEqual([true, "dark", "system"])
      expect(checked()).toBe("true")
      expect(blockers()).toHaveLength(1)
      frames.splice(0).forEach((frame) => frame(0))
      expect(blockers()).toHaveLength(0)

      system.setSystemDark(false)
      expect(shown()).toEqual([false, "light", "system"])
      expect(checked()).toBe("false")
      frames.splice(0).forEach((frame) => frame(0))
    })

    it("tells the new state in a switch that arrives after the system changed", async () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      system.setSystemDark(true)
      parse()
      await vi.waitFor(() => expect(checked()).toBe("true"))
      expect(shown()).toEqual([true, "dark", "system"])
    })

    it.each(["light", "dark"])("never follows the system in the fixed %s theme", (saved) => {
      window.localStorage.setItem("theme", saved)
      const system = mockSystemDark(saved === "light")
      initTheme("theme")
      parse()
      endParsing()
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expect(shown()).toEqual([saved === "dark", saved, saved])
        expect(checked()).toBe(String(saved === "dark"))
      }
    })

    it("reads the choice again only when the page comes back from the page cache", () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      parse()
      endParsing()
      window.localStorage.setItem("theme", "dark")
      showPage(false)
      expect(shown()).toEqual([false, "light", "system"])
      showPage()
      expect(shown()).toEqual([true, "dark", "dark"])
      expect(checked()).toBe("true")

      window.localStorage.removeItem("theme")
      showPage()
      expect(shown()).toEqual([false, "light", "system"])
      system.setSystemDark(true)
      expect(shown()).toEqual([true, "dark", "system"])
      expect(checked()).toBe("true")
    })

    it("keeps the theme of the page when the page cache finds the storage blocked", () => {
      mockSystemDark(false)
      window.localStorage.setItem("theme", "dark")
      initTheme("theme")
      parse()
      endParsing()
      const denied = coverStorage({ getItem: refuseStorage })
      showPage()
      expect(denied).toHaveBeenCalled()
      expect(shown()).toEqual([true, "dark", "dark"])
      expect(checked()).toBe("true")
    })

    it("keeps telling the state after Astro removes ssr, until the island takes over", () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      parse()
      endParsing()
      controls.querySelector("astro-island")?.removeAttribute("ssr")
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expect(shown()).toEqual([dark, dark ? "dark" : "light", "system"])
        expect(checked()).toBe(String(dark))
      }
    })

    it("leaves the switch, the system and the page cache to the island that took over", async () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      parse()
      document.dispatchEvent(new Event(THEME_HYDRATED_EVENT))
      toggle()?.setAttribute("aria-checked", "changed")
      system.setSystemDark(true)
      window.localStorage.setItem("theme", "dark")
      showPage()
      await settle()
      endParsing()
      expect(shown()).toEqual([false, "light", "system"])
      expect(checked()).toBe("changed")
    })
  })

  it("is self-contained so it can be serialized into the page", () => {
    mockSystemDark(false)
    window.localStorage.setItem("theme", "dark")
    new Function(`(${initTheme.toString()})("theme")`)()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })
})
