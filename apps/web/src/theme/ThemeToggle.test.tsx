// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import { applyTheme, initTheme, THEME_HYDRATED_EVENT, THEME_STORAGE_KEY } from "./theme"
import { ThemeToggle } from "./ThemeToggle"

const LABEL = "Dark mode"

const root = () => document.documentElement
const themeSwitch = () => screen.getByRole("switch", { name: LABEL })
const saved = () => window.localStorage.getItem("theme")

beforeEach(() => {
  window.localStorage.clear()
  root().className = ""
  root().style.colorScheme = ""
  delete root().dataset.themePreference
  // A switch of the previous test may still be waiting for its frame.
  transitionBlockers().forEach((style) => style.remove())
  mockSystemDark(false)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** The theme on the page and, in the attribute, the choice behind it: `system` is no choice. */
const expectTheme = (theme: "light" | "dark", preference: "light" | "dark" | "system") => {
  expect(root().classList.contains("dark")).toBe(theme === "dark")
  expect(root().style.colorScheme).toBe(theme)
  expect(root().dataset.themePreference).toBe(preference)
  expect(themeSwitch()).toHaveAttribute("aria-checked", String(theme === "dark"))
}

const refuse = () => {
  throw new Error("blocked")
}

const BLOCKED_STORAGE = [
  {
    name: "reading",
    deny: () => vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(refuse),
  },
  {
    name: "writing",
    deny: () => vi.spyOn(window.Storage.prototype, "setItem").mockImplementation(refuse),
  },
  {
    name: "removing",
    deny: () => vi.spyOn(window.Storage.prototype, "removeItem").mockImplementation(refuse),
  },
  {
    name: "the storage itself",
    deny: () => vi.spyOn(window, "localStorage", "get").mockImplementation(refuse),
  },
]

/** Every time that the choice was saved or removed. */
const recordWrites = () => {
  const set = vi.spyOn(window.Storage.prototype, "setItem")
  const remove = vi.spyOn(window.Storage.prototype, "removeItem")
  return () => [
    ...set.mock.calls.map(([key, value]) => `${key}=${value}`),
    ...remove.mock.calls.map(([key]) => `${key} removed`),
  ]
}

/** What the browser sends when a page appears, `persisted` if it comes from the page cache. */
const showPage = (persisted = true) =>
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }))

const transitionBlockers = () =>
  [...document.head.querySelectorAll("style")].filter((style) =>
    style.textContent?.includes("transition:none")
  )

const captureFrames = () => {
  const frames: FrameRequestCallback[] = []
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback)
    return frames.length
  })
  return { flush: () => frames.splice(0).forEach((frame) => frame(0)) }
}

describe("ThemeToggle", () => {
  it("offers one switch, reached with Tab, without a menu or another button", async () => {
    render(<ThemeToggle label={LABEL} />)
    await userEvent.setup().tab()
    expect(themeSwitch()).toHaveFocus()
    expect(screen.queryAllByRole("button")).toEqual([])
    expect(document.querySelector("[aria-haspopup]")).toBeNull()
  })

  it.each([
    { systemDark: false, system: "light", opposite: "dark" },
    { systemDark: true, system: "dark", opposite: "light" },
  ] as const)(
    "saves the $opposite theme on a $system system and follows the system again when pressed back",
    async ({ systemDark, system, opposite }) => {
      const media = mockSystemDark(systemDark)
      render(<ThemeToggle label={LABEL} />)
      expectTheme(system, "system")
      const user = userEvent.setup()

      await user.click(themeSwitch())
      expectTheme(opposite, opposite)
      expect(saved()).toBe(opposite)

      await user.click(themeSwitch())
      expectTheme(system, "system")
      expect(saved()).toBeNull()

      act(() => media.setSystemDark(!systemDark))
      expectTheme(opposite, "system")
      expect(saved()).toBeNull()
    }
  )

  it("keeps a choice that the system comes to match, until the switch is pressed", async () => {
    window.localStorage.setItem("theme", "dark")
    const system = mockSystemDark(false)
    render(<ThemeToggle label={LABEL} />)
    for (const dark of [true, false, true]) {
      act(() => system.setSystemDark(dark))
      expectTheme("dark", "dark")
      expect(saved()).toBe("dark")
    }

    await userEvent.setup().click(themeSwitch())
    expectTheme("light", "light")
    expect(saved()).toBe("light")
  })

  it.each([
    { value: "dark", systemDark: false, theme: "dark", preference: "dark" },
    { value: "light", systemDark: true, theme: "light", preference: "light" },
    { value: "system", systemDark: true, theme: "dark", preference: "system" },
    { value: "sepia", systemDark: false, theme: "light", preference: "system" },
  ] as const)(
    "still understands the saved value $value, without writing it again",
    ({ value, systemDark, theme, preference }) => {
      window.localStorage.setItem("theme", value)
      mockSystemDark(systemDark)
      const writes = recordWrites()
      render(<ThemeToggle label={LABEL} />)
      expectTheme(theme, preference)
      expect(saved()).toBe(value)
      expect(writes()).toEqual([])
    }
  )

  it.each(BLOCKED_STORAGE)(
    "applies every choice, and keeps it in the page cache, when $name is blocked",
    async ({ deny }) => {
      deny()
      render(<ThemeToggle label={LABEL} />)
      expectTheme("light", "system")
      const user = userEvent.setup()
      for (const theme of ["dark", "light", "dark"] as const) {
        await user.click(themeSwitch())
        const preference = theme === "dark" ? "dark" : "system"
        expectTheme(theme, preference)
        act(() => void showPage())
        expectTheme(theme, preference)
      }
    }
  )

  it("trusts the storage again after a choice that could be saved", async () => {
    const denied = vi.spyOn(window.Storage.prototype, "setItem").mockImplementation(refuse)
    render(<ThemeToggle label={LABEL} />)
    const user = userEvent.setup()
    await user.click(themeSwitch())
    expectTheme("dark", "dark")
    denied.mockRestore()
    await user.click(themeSwitch())
    expectTheme("light", "system")

    window.localStorage.setItem("theme", "dark")
    act(() => void showPage())
    expectTheme("dark", "dark")
  })

  it("reads the choice of another page only when it comes back from the page cache", () => {
    const system = mockSystemDark(false)
    const frames = captureFrames()
    render(<ThemeToggle label={LABEL} />)
    window.localStorage.setItem("theme", "dark")
    act(() => void showPage(false))
    expectTheme("light", "system")
    act(() => void showPage())
    expectTheme("dark", "dark")
    expect(transitionBlockers()).not.toEqual([])
    frames.flush()

    window.localStorage.removeItem("theme")
    act(() => void showPage())
    expectTheme("light", "system")
    act(() => system.setSystemDark(true))
    expectTheme("dark", "system")
    frames.flush()
  })

  it("follows a system change without CSS transitions until the next frame", () => {
    const system = mockSystemDark(false)
    const frames = captureFrames()
    render(<ThemeToggle label={LABEL} />)

    act(() => system.setSystemDark(true))

    expectTheme("dark", "system")
    expect(transitionBlockers()).not.toEqual([])
    frames.flush()
    expect(transitionBlockers()).toEqual([])
  })

  it("catches up with a system change that happened before the island arrived", () => {
    const system = mockSystemDark(false)
    initTheme(THEME_STORAGE_KEY)
    system.setSystemDark(true)
    render(<ThemeToggle label={LABEL} />)
    expectTheme("dark", "system")
  })

  it("ignores system changes when a theme was chosen explicitly", () => {
    window.localStorage.setItem("theme", "light")
    const system = mockSystemDark(false)
    render(<ThemeToggle label={LABEL} />)
    for (const dark of [true, false, true]) {
      act(() => system.setSystemDark(dark))
      expectTheme("light", "light")
    }
  })

  it("does not lose a system change right after the choice is removed", async () => {
    window.localStorage.setItem("theme", "dark")
    const system = mockSystemDark(false)
    render(<ThemeToggle label={LABEL} />)

    // Outside act and in one task: React has not committed the choice yet.
    themeSwitch().click()
    expect(root()).not.toHaveClass("dark")
    system.setSystemDark(true)

    await waitFor(() => expectTheme("dark", "system"))
    expect(saved()).toBeNull()
  })

  it("suspends CSS transitions while switching", async () => {
    const frames = captureFrames()
    render(<ThemeToggle label={LABEL} />)
    await userEvent.setup().click(themeSwitch())
    expect(transitionBlockers()).not.toEqual([])
    frames.flush()
    expect(transitionBlockers()).toEqual([])
  })
})

describe("ThemeToggle first key during hydration (#44, CA-34)", () => {
  let reactRoot: Root | undefined
  let page: HTMLDivElement | undefined

  afterEach(() => {
    act(() => reactRoot?.unmount())
    page?.remove()
    reactRoot = undefined
    page = undefined
  })

  /** The page with the focus on the switch while the script of the island is still on its way. */
  const holdIsland = () => {
    // Rendered on the untouched page, as the server knows neither the saved value nor the system.
    const markup = renderToString(<ThemeToggle label={LABEL} />)
    expect(markup).toContain('aria-checked="false"')
    initTheme(THEME_STORAGE_KEY)
    page = document.createElement("div")
    page.dataset.themeControls = ""
    const island = document.createElement("astro-island")
    island.setAttribute("ssr", "")
    island.innerHTML = markup
    page.append(island)
    document.body.append(page)
    document.dispatchEvent(new Event("DOMContentLoaded"))
    const button = themeSwitch()
    button.focus()
    return { button, island }
  }

  /**
   * Starts hydrating the island and returns before React runs. An event dispatched right away makes
   * React hydrate while handling it. As in Astro, `ssr` is gone by then, although the switch is
   * still the one of the server. `afterRender` runs between the first render and its commit.
   */
  const hydrate = (island: HTMLElement, afterRender?: () => void) => {
    const onRecoverableError = vi.fn()
    const onRender = vi.fn()
    if (afterRender) onRender.mockImplementationOnce(afterRender)
    const Probe = () => {
      onRender()
      return null
    }
    const app = (
      <>
        <ThemeToggle label={LABEL} />
        {afterRender && <Probe />}
      </>
    )
    reactRoot = hydrateRoot(island, app, { onRecoverableError })
    island.removeAttribute("ssr")
    return onRecoverableError
  }

  /** Resolves once the island has committed and taken over from the head script. */
  const waitForHandover = () => {
    const handover = vi.fn()
    document.addEventListener(THEME_HYDRATED_EVENT, handover, { once: true })
    return {
      handover,
      done: () => waitFor(() => expect(handover).toHaveBeenCalledTimes(1)),
    }
  }

  /** React warns about a markup that differs in the console, and only in development. */
  const mismatches = (errors: { mock: { calls: unknown[][] } }) =>
    errors.mock.calls.filter((call) => /hydrat/i.test(call.map(String).join(" ")))

  const startHydration = () => {
    const { button, island } = holdIsland()
    return { button, onRecoverableError: hydrate(island) }
  }

  /** Listeners of the system theme that are still installed, by the head script or the island. */
  const systemListeners = ({ spy }: ReturnType<typeof mockSystemDark>) =>
    spy.mock.results.reduce((total, result) => {
      if (result.type !== "return") return total
      const removed = vi.mocked(result.value.removeEventListener).mock.calls.map((call) => call[1])
      const added = vi.mocked(result.value.addEventListener).mock.calls.map((call) => call[1])
      return total + added.filter((listener) => !removed.includes(listener)).length
    }, 0)

  /** The same for the return from the page cache. */
  const recordPageListeners = () => {
    const add = vi.spyOn(window, "addEventListener")
    const remove = vi.spyOn(window, "removeEventListener")
    const of = (calls: readonly (readonly unknown[])[]) =>
      calls.filter(([type]) => type === "pageshow").map((call) => call[1])
    return () => {
      const removed = of(remove.mock.calls)
      return of(add.mock.calls).filter((listener) => !removed.includes(listener)).length
    }
  }

  /** As a browser does: a button is clicked by the keydown of Enter and by the keyup of Space. */
  const pressFocused = (key: string) => {
    const send = (type: string) =>
      document.activeElement?.dispatchEvent(
        new KeyboardEvent(type, { key, bubbles: true, cancelable: true })
      )
    const click = () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.click()
    }
    const down = send("keydown")
    if (down && key === "Enter") click()
    const up = send("keyup")
    if (down && up && key === " ") click()
  }

  const KEYS = ["Enter", " "]
  const CASES = [
    { was: null, system: "light", theme: "dark", preference: "dark", write: "theme=dark" },
    { was: null, system: "dark", theme: "light", preference: "light", write: "theme=light" },
    { was: "light", system: "light", theme: "dark", preference: "dark", write: "theme=dark" },
    { was: "dark", system: "dark", theme: "light", preference: "light", write: "theme=light" },
    { was: "dark", system: "light", theme: "light", preference: "system", write: "theme removed" },
    { was: "light", system: "dark", theme: "dark", preference: "system", write: "theme removed" },
  ] as const

  it.each(CASES.flatMap((entry) => KEYS.map((key) => ({ ...entry, key }))))(
    "runs once with $key when the saved value is $was on a $system system",
    async ({ was, system, theme, preference, write, key }) => {
      mockSystemDark(system === "dark")
      if (was) window.localStorage.setItem("theme", was)
      const writes = recordWrites()
      const { button, onRecoverableError } = startHydration()

      pressFocused(key)

      // Same task: nothing was awaited between hydrateRoot and here.
      expect(root().classList.contains("dark")).toBe(theme === "dark")
      expect(root().dataset.themePreference).toBe(preference)
      expect(writes()).toEqual([write])
      expect(button).toHaveFocus()

      await waitFor(() => expectTheme(theme, preference))
      expect(writes()).toEqual([write])
      expect(themeSwitch()).toBe(button)
      expect(button).toHaveFocus()
      expect(screen.queryByRole("menu")).toBeNull()
      expect(onRecoverableError).not.toHaveBeenCalled()
    }
  )

  it.each(BLOCKED_STORAGE.flatMap((entry) => KEYS.map((key) => ({ ...entry, key }))))(
    "keeps the choice made with $key, also in the page cache, when $name is blocked",
    async ({ deny, key }) => {
      deny()
      const { button } = startHydration()

      pressFocused(key)

      await waitFor(() => expectTheme("dark", "dark"))
      act(() => void showPage())
      expectTheme("dark", "dark")
      expect(button).toHaveFocus()
    }
  )

  it.each(KEYS)("does not bring back a choice that %j could not remove", async (key) => {
    window.localStorage.setItem("theme", "dark")
    vi.spyOn(window.Storage.prototype, "removeItem").mockImplementation(refuse)
    startHydration()

    pressFocused(key)

    await waitFor(() => expectTheme("light", "system"))
    expect(saved()).toBe("dark")
    act(() => void showPage())
    expectTheme("light", "system")
  })

  it.each(KEYS)("follows a system change in the same task as %j removes a choice", async (key) => {
    window.localStorage.setItem("theme", "dark")
    const system = mockSystemDark(false)
    startHydration()

    pressFocused(key)
    expect(root()).not.toHaveClass("dark")
    system.setSystemDark(true)

    await waitFor(() => expectTheme("dark", "system"))
  })

  it.each(KEYS)(
    "follows the system while the island is held and then runs once with %j",
    async (key) => {
      const system = mockSystemDark(false)
      const writes = recordWrites()
      const { button, island } = holdIsland()
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expectTheme(dark ? "dark" : "light", "system")
        expect(button).toHaveFocus()
      }
      expect(systemListeners(system)).toBe(1)

      const onRecoverableError = hydrate(island)
      pressFocused(key)

      await waitFor(() => expectTheme("light", "light"))
      expect(writes()).toEqual(["theme=light"])
      // The island took over from the head script: one listener, neither two nor none.
      expect(systemListeners(system)).toBe(1)
      for (const dark of [false, true]) {
        act(() => system.setSystemDark(dark))
        expectTheme("light", "light")
      }
      act(() => pressFocused(key))
      expectTheme("dark", "system")
      expect(writes()).toEqual(["theme=light", "theme removed"])
      act(() => system.setSystemDark(false))
      expectTheme("light", "system")
      expect(themeSwitch()).toBe(button)
      expect(button).toHaveFocus()
      expect(onRecoverableError).not.toHaveBeenCalled()

      act(() => reactRoot?.unmount())
      reactRoot = undefined
      expect(systemListeners(system)).toBe(0)
    }
  )

  it.each(
    KEYS.flatMap((key) =>
      [[true], [true, false], [true, false, true]].map((changes) => ({ key, changes }))
    )
  )(
    "tells the system changes $changes made before React commits and runs once with $key",
    async ({ key, changes }) => {
      const system = mockSystemDark(false)
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
      const writes = recordWrites()
      const { handover, done } = waitForHandover()
      const { button, onRecoverableError } = startHydration()
      const expectSystem = (dark: boolean) => {
        expectTheme(dark ? "dark" : "light", "system")
        expect(button).toHaveFocus()
        expect(systemListeners(system)).toBe(1)
      }

      // Same task as hydrateRoot, already without `ssr`.
      for (const dark of changes) {
        system.setSystemDark(dark)
        expectSystem(dark)
      }
      expect(handover).not.toHaveBeenCalled()
      await done()
      const last = changes.at(-1) ?? false
      await waitFor(() => expectSystem(last))

      for (const dark of [!last, last, true]) {
        act(() => system.setSystemDark(dark))
        expectSystem(dark)
      }
      act(() => pressFocused(key))
      expect(writes()).toEqual(["theme=light"])
      expectTheme("light", "light")
      expect(themeSwitch()).toBe(button)
      expect(button).toHaveFocus()
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(mismatches(errors)).toEqual([])

      act(() => reactRoot?.unmount())
      reactRoot = undefined
      expect(systemListeners(system)).toBe(0)
    }
  )

  it("tells a system change made between the first render and its commit", async () => {
    const system = mockSystemDark(false)
    const { done } = waitForHandover()
    const { button, island } = holdIsland()
    hydrate(island, () => system.setSystemDark(true))

    await done()
    await waitFor(() => expectTheme("dark", "system"))
    expect(button).toHaveFocus()
    expect(systemListeners(system)).toBe(1)
  })

  it("does not keep a system change that was undone before the commit", async () => {
    const system = mockSystemDark(false)
    const { done } = waitForHandover()
    const { island } = holdIsland()
    const onRecoverableError = hydrate(island, () => {
      system.setSystemDark(true)
      expectTheme("dark", "system")
      // The system is light again, but the head script has not been told yet.
      mockSystemDark(false)
    })

    await done()
    await waitFor(() => expectTheme("light", "system"))
    expect(onRecoverableError).not.toHaveBeenCalled()
  })

  it("leaves the switch to the mounted island", async () => {
    const system = mockSystemDark(false)
    const { done } = waitForHandover()
    const { island } = holdIsland()
    hydrate(island)
    await done()

    // Only React may write from here on, and it has no reason to.
    themeSwitch().setAttribute("aria-checked", "mixed")
    page?.append(document.createElement("i"))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(themeSwitch()).toHaveAttribute("aria-checked", "mixed")
    expect(systemListeners(system)).toBe(1)
  })

  it.each(["light", "dark"] as const)(
    "keeps the fixed %s theme when the system changes before and after the hydration",
    (fixed) => {
      window.localStorage.setItem("theme", fixed)
      const system = mockSystemDark(fixed === "light")
      const { island } = holdIsland()
      const expectFixed = () => {
        for (const dark of [true, false, true]) {
          act(() => system.setSystemDark(dark))
          expectTheme(fixed, fixed)
        }
        expect(systemListeners(system)).toBe(1)
      }
      expectFixed()
      act(() => void hydrate(island))
      expectFixed()
    }
  )

  it("reads the choice again from the page cache, with the island held and then mounted", () => {
    const listeners = recordPageListeners()
    const { button, island } = holdIsland()
    window.localStorage.setItem("theme", "dark")
    showPage(false)
    expectTheme("light", "system")
    showPage()
    expectTheme("dark", "dark")
    expect(listeners()).toBe(1)

    act(() => void hydrate(island))
    expectTheme("dark", "dark")
    expect(listeners()).toBe(1)
    window.localStorage.removeItem("theme")
    act(() => void showPage())
    expectTheme("light", "system")
    expect(button).toHaveFocus()

    act(() => reactRoot?.unmount())
    reactRoot = undefined
    expect(listeners()).toBe(0)
  })

  it.each([
    { before: null, system: "light", theme: "light", preference: "system" },
    { before: null, system: "dark", theme: "dark", preference: "system" },
    { before: "dark", system: "light", theme: "dark", preference: "dark" },
    { before: "light", system: "dark", theme: "light", preference: "light" },
  ] as const)(
    "tells the real state before and after the island hydrates ($before, $system system)",
    ({ before, system, theme, preference }) => {
      mockSystemDark(system === "dark")
      if (before) window.localStorage.setItem("theme", before)
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
      const { button, island } = holdIsland()
      // React has not run yet: this is what a screen reader finds while the island is held.
      expectTheme(theme, preference)
      expect(button).toHaveFocus()

      const onRecoverableError = vi.fn()
      act(() => {
        reactRoot = hydrateRoot(island, <ThemeToggle label={LABEL} />, { onRecoverableError })
      })
      expectTheme(theme, preference)
      expect(button).toHaveFocus()
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(errors).not.toHaveBeenCalled()
    }
  )
})

describe("ThemeToggle test isolation", () => {
  // Runs before the shared beforeEach, as a theme left behind by a previous test would.
  beforeAll(() => {
    applyTheme(root(), "dark", "dark")
    window.localStorage.setItem("theme", "dark")
  })

  it("starts each test without the theme of the previous one", () => {
    expect(root()).not.toHaveClass("dark")
    expect(root().style.colorScheme).toBe("")
    expect(root().dataset.themePreference).toBeUndefined()
    expect(window.localStorage.getItem("theme")).toBeNull()
  })
})
