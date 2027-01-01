// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import {
  applyTheme,
  followsSystem,
  initTheme,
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

describe("applyTheme", () => {
  it("sets the dark class and color scheme on the root element", () => {
    applyTheme(document.documentElement, "dark", "system")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.style.colorScheme).toBe("dark")
    expect(document.documentElement.dataset.themePreference).toBe("system")
    expect(followsSystem(document.documentElement)).toBe(true)

    applyTheme(document.documentElement, "light", "light")
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.style.colorScheme).toBe("light")
    expect(document.documentElement.dataset.themePreference).toBe("light")
    expect(followsSystem(document.documentElement)).toBe(false)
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
    vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    expect(() => initTheme("theme")).not.toThrow()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.dataset.themePreference).toBe("system")
  })

  describe("ARIA states of the server markup", () => {
    const SWITCH = '<button role="switch" aria-checked="false"></button>'
    const AUTO = '<button aria-pressed="true"></button>'
    let controls: HTMLDivElement

    const parse = (html: string) => {
      controls.innerHTML = `<astro-island ssr>${html}</astro-island>`
      document.body.append(controls)
    }
    const states = () => [
      controls.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
      controls.querySelector("[aria-pressed]")?.getAttribute("aria-pressed"),
    ]
    const endParsing = () => document.dispatchEvent(new Event("DOMContentLoaded"))
    /** Adds a node and leaves time for an observer that is still connected to see it. */
    const settle = async () => {
      document.body.append(document.createElement("i"))
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    beforeEach(() => {
      controls = document.createElement("div")
      controls.dataset.themeControls = ""
    })

    afterEach(() => {
      endParsing()
      document.body.replaceChildren()
    })

    it.each([
      { saved: null, systemDark: false, expected: ["false", "true"] },
      { saved: null, systemDark: true, expected: ["true", "true"] },
      { saved: "dark", systemDark: false, expected: ["true", "false"] },
      { saved: "light", systemDark: true, expected: ["false", "false"] },
    ])(
      "tells the real state when $saved is saved (system dark: $systemDark) and then stops",
      async ({ saved, systemDark, expected }) => {
        mockSystemDark(systemDark)
        if (saved) window.localStorage.setItem("theme", saved)
        initTheme("theme")
        parse(SWITCH + AUTO)
        await vi.waitFor(() => expect(states()).toEqual(expected))
        await settle()

        controls.querySelector('[role="switch"]')?.setAttribute("aria-checked", "changed")
        await settle()
        endParsing()
        expect(states()).toEqual(["changed", expected[1]])
      }
    )

    it("corrects the switch even when Auto comes in a later piece of the document", async () => {
      mockSystemDark(false)
      window.localStorage.setItem("theme", "dark")
      initTheme("theme")
      parse(SWITCH)
      await vi.waitFor(() => expect(states()).toEqual(["true", undefined]))
      controls.querySelector("astro-island")?.insertAdjacentHTML("beforeend", AUTO)
      await vi.waitFor(() => expect(states()).toEqual(["true", "false"]))
    })

    it("stops at the end of a document without controls", async () => {
      mockSystemDark(true)
      initTheme("theme")
      endParsing()
      parse(SWITCH + AUTO)
      await settle()
      expect(states()).toEqual(["false", "true"])
    })

    const shown = () => {
      const root = document.documentElement
      return [root.classList.contains("dark"), root.style.colorScheme, root.dataset.themePreference]
    }
    const blockers = () =>
      [...document.head.querySelectorAll("style")].filter((style) =>
        style.textContent?.includes("transition:none")
      )

    it("follows the system in Auto while the island is held, without CSS transitions", () => {
      const frames: FrameRequestCallback[] = []
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => frames.push(frame))
      const system = mockSystemDark(false)
      initTheme("theme")
      parse(SWITCH + AUTO)
      endParsing()
      expect(blockers()).toHaveLength(0)

      system.setSystemDark(true)
      expect(shown()).toEqual([true, "dark", "system"])
      expect(states()).toEqual(["true", "true"])
      expect(blockers()).toHaveLength(1)
      frames.splice(0).forEach((frame) => frame(0))
      expect(blockers()).toHaveLength(0)

      system.setSystemDark(false)
      expect(shown()).toEqual([false, "light", "system"])
      expect(states()).toEqual(["false", "true"])
      frames.splice(0).forEach((frame) => frame(0))
    })

    it("tells the new state in controls that arrive after the system changed", async () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      system.setSystemDark(true)
      parse(SWITCH + AUTO)
      await vi.waitFor(() => expect(states()).toEqual(["true", "true"]))
      expect(shown()).toEqual([true, "dark", "system"])
    })

    it.each(["light", "dark"])("never follows the system in the fixed %s theme", (saved) => {
      window.localStorage.setItem("theme", saved)
      const system = mockSystemDark(saved === "light")
      initTheme("theme")
      parse(SWITCH + AUTO)
      endParsing()
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expect(shown()).toEqual([saved === "dark", saved, saved])
        expect(states()).toEqual([String(saved === "dark"), "false"])
      }
    })

    it("keeps telling the state after Astro removes ssr, until the island takes over", () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      parse(SWITCH + AUTO)
      endParsing()
      controls.querySelector("astro-island")?.removeAttribute("ssr")
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expect(shown()).toEqual([dark, dark ? "dark" : "light", "system"])
        expect(states()).toEqual([String(dark), "true"])
      }
    })

    it("leaves the controls and the system to the island once it took over", async () => {
      const system = mockSystemDark(false)
      initTheme("theme")
      parse(SWITCH + AUTO)
      document.dispatchEvent(new Event(THEME_HYDRATED_EVENT))
      const toggle = controls.querySelector('[role="switch"]')
      toggle?.setAttribute("aria-checked", "changed")
      system.setSystemDark(true)
      await settle()
      endParsing()
      expect(shown()).toEqual([false, "light", "system"])
      expect(states()).toEqual(["changed", "true"])
    })
  })

  it("is self-contained so it can be serialized into the page", () => {
    mockSystemDark(false)
    window.localStorage.setItem("theme", "dark")
    new Function(`(${initTheme.toString()})("theme")`)()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })
})
