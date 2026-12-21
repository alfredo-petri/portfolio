// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import { applyTheme, initTheme, parsePreference, resolveTheme, THEME_STORAGE_KEY } from "./theme"

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.className = ""
  document.documentElement.style.colorScheme = ""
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
    applyTheme(document.documentElement, "dark")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.style.colorScheme).toBe("dark")

    applyTheme(document.documentElement, "light")
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.style.colorScheme).toBe("light")
  })
})

describe("initTheme (inline script)", () => {
  it("applies a saved dark preference before the islands load", () => {
    mockSystemDark(false)
    window.localStorage.setItem("theme", "dark")
    initTheme("theme")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })

  it("falls back to the system when storage is blocked", () => {
    mockSystemDark(true)
    vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    expect(() => initTheme("theme")).not.toThrow()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })

  it("is self-contained so it can be serialized into the page", () => {
    mockSystemDark(false)
    window.localStorage.setItem("theme", "dark")
    new Function(`(${initTheme.toString()})("theme")`)()
    expect(document.documentElement.classList.contains("dark")).toBe(true)
  })
})
