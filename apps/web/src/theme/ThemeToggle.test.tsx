// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import { applyTheme, initTheme, THEME_HYDRATED_EVENT, THEME_STORAGE_KEY } from "./theme"
import { ThemeToggle } from "./ThemeToggle"

const LABELS = { label: "Dark mode", light: "Light", dark: "Dark", system: "Auto" }

const root = () => document.documentElement
const themeSwitch = () => screen.getByRole("switch", { name: "Dark mode" })
const auto = () => screen.getByRole("button", { name: "Auto" })
const saved = () => window.localStorage.getItem("theme")

beforeEach(() => {
  window.localStorage.clear()
  root().className = ""
  root().style.colorScheme = ""
  delete root().dataset.themePreference
  // A switch of the previous test may still be waiting for its frame.
  transitionBlocker()?.remove()
  mockSystemDark(false)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const expectTheme = (theme: "light" | "dark", preference: "light" | "dark" | "system") => {
  expect(root().classList.contains("dark")).toBe(theme === "dark")
  expect(root().style.colorScheme).toBe(theme)
  expect(root().dataset.themePreference).toBe(preference)
}

const expectControls = (checked: boolean, following: boolean) => {
  expect(themeSwitch()).toHaveAttribute("aria-checked", String(checked))
  expect(auto()).toHaveAttribute("aria-pressed", String(following))
}

const blocked = () => {
  throw new Error("blocked")
}

const BLOCKED_STORAGE = [
  {
    name: "reading",
    block: () => vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(blocked),
  },
  {
    name: "writing",
    block: () => vi.spyOn(window.Storage.prototype, "setItem").mockImplementation(blocked),
  },
  {
    name: "the storage itself",
    block: () => vi.spyOn(window, "localStorage", "get").mockImplementation(blocked),
  },
]

const transitionBlocker = () =>
  [...document.head.querySelectorAll("style")].find((style) =>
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
  it("offers a switch and then Auto, both reached with Tab, and no menu", async () => {
    render(<ThemeToggle labels={LABELS} />)
    const user = userEvent.setup()

    await user.tab()
    expect(themeSwitch()).toHaveFocus()
    await user.tab()
    expect(auto()).toHaveFocus()
    expect(screen.getAllByRole("button")).toEqual([auto()])
    expect(document.querySelector("[aria-haspopup]")).toBeNull()
  })

  it.each([
    { systemDark: false, opposite: "dark" },
    { systemDark: true, opposite: "light" },
  ] as const)(
    "fixes the $opposite theme with one press and returns to the system with Auto",
    async ({ systemDark, opposite }) => {
      mockSystemDark(systemDark)
      const system = systemDark ? "dark" : "light"
      render(<ThemeToggle labels={LABELS} />)
      expectTheme(system, "system")
      expectControls(systemDark, true)
      const user = userEvent.setup()

      await user.click(themeSwitch())
      expectTheme(opposite, opposite)
      expectControls(!systemDark, false)
      expect(saved()).toBe(opposite)

      await user.click(auto())
      expectTheme(system, "system")
      expectControls(systemDark, true)
      expect(saved()).toBe("system")
    }
  )

  it("keeps following the system when Auto is pressed again", async () => {
    render(<ThemeToggle labels={LABELS} />)
    await userEvent.setup().click(auto())
    expectTheme("light", "system")
    expectControls(false, true)
  })

  it.each([
    { value: "dark", checked: true, following: false },
    { value: "light", checked: false, following: false },
    { value: "sepia", checked: false, following: true },
  ])("shows the saved value $value", ({ value, checked, following }) => {
    window.localStorage.setItem("theme", value)
    render(<ThemeToggle labels={LABELS} />)
    expectControls(checked, following)
  })

  it.each(BLOCKED_STORAGE)(
    "applies every choice without an error when $name is blocked",
    async ({ block }) => {
      const system = mockSystemDark(false)
      block()
      render(<ThemeToggle labels={LABELS} />)
      expectControls(false, true)
      const user = userEvent.setup()

      await user.click(themeSwitch())
      expectTheme("dark", "dark")
      expectControls(true, false)

      await user.click(auto())
      act(() => system.setSystemDark(true))
      expectTheme("dark", "system")
      expectControls(true, true)

      await user.click(themeSwitch())
      act(() => system.setSystemDark(false))
      act(() => system.setSystemDark(true))
      expectTheme("light", "light")
      expectControls(false, false)
    }
  )

  it("follows a system change without CSS transitions until the next frame", () => {
    const system = mockSystemDark(false)
    const frames = captureFrames()
    render(<ThemeToggle labels={LABELS} />)

    act(() => system.setSystemDark(true))

    expectTheme("dark", "system")
    expectControls(true, true)
    expect(transitionBlocker()).toBeDefined()
    frames.flush()
    expect(transitionBlocker()).toBeUndefined()
  })

  it("catches up with a system change that happened before the island arrived", () => {
    const system = mockSystemDark(false)
    initTheme(THEME_STORAGE_KEY)
    system.setSystemDark(true)
    render(<ThemeToggle labels={LABELS} />)
    expectTheme("dark", "system")
    expectControls(true, true)
  })

  it("ignores system changes when a theme was chosen explicitly", async () => {
    window.localStorage.setItem("theme", "light")
    const system = mockSystemDark(false)
    render(<ThemeToggle labels={LABELS} />)

    act(() => system.setSystemDark(true))
    expectTheme("light", "light")
    expectControls(false, false)

    await userEvent.setup().click(auto())
    expectTheme("dark", "system")
    act(() => system.setSystemDark(false))
    expectTheme("light", "system")
    expectControls(false, true)
  })

  it("does not lose a system change that comes right after Auto, before React renders", async () => {
    window.localStorage.setItem("theme", "light")
    const system = mockSystemDark(false)
    render(<ThemeToggle labels={LABELS} />)

    // Outside act and in one task: React has not committed the choice yet.
    auto().click()
    system.setSystemDark(true)

    expectTheme("dark", "system")
    await waitFor(() => expectControls(true, true))
  })

  it("suspends CSS transitions while switching", async () => {
    const frames = captureFrames()
    render(<ThemeToggle labels={LABELS} />)
    await userEvent.setup().click(themeSwitch())
    expect(transitionBlocker()).toBeDefined()
    frames.flush()
    expect(transitionBlocker()).toBeUndefined()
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

  /** The page with the focus on a control while the script of the island is still on its way. */
  const holdIsland = (control: () => HTMLElement) => {
    // Rendered on the untouched page, as the server knows neither the saved value nor the system.
    const markup = renderToString(<ThemeToggle labels={LABELS} />)
    expect(markup).toContain('aria-checked="false"')
    expect(markup).toContain('aria-pressed="true"')
    initTheme(THEME_STORAGE_KEY)
    page = document.createElement("div")
    page.dataset.themeControls = ""
    const island = document.createElement("astro-island")
    island.setAttribute("ssr", "")
    island.innerHTML = markup
    page.append(island)
    document.body.append(page)
    document.dispatchEvent(new Event("DOMContentLoaded"))
    const button = control()
    button.focus()
    return { button, island }
  }

  /**
   * Starts hydrating the island and returns before React runs. An event dispatched right away makes
   * React hydrate while handling it. As in Astro, `ssr` is gone by then, although the controls are
   * still those of the server. `afterRender` runs between the first render and its commit.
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
        <ThemeToggle labels={LABELS} />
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

  const startHydration = (control: () => HTMLElement) => {
    const { button, island } = holdIsland(control)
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
    { name: "switch", control: themeSwitch, before: null, theme: "dark", preference: "dark" },
    { name: "switch", control: themeSwitch, before: "dark", theme: "light", preference: "light" },
    { name: "switch", control: themeSwitch, before: "light", theme: "dark", preference: "dark" },
    { name: "Auto", control: auto, before: "dark", theme: "light", preference: "system" },
    { name: "Auto", control: auto, before: null, theme: "light", preference: "system" },
  ] as const
  const DARK_SYSTEM_CASES = [
    { name: "switch", control: themeSwitch, before: null, theme: "light", preference: "light" },
    { name: "Auto", control: auto, before: null, theme: "dark", preference: "system" },
    { name: "Auto", control: auto, before: "light", theme: "dark", preference: "system" },
  ] as const
  const FIRST_KEYS = [
    ...CASES.map((entry) => ({ ...entry, systemDark: false })),
    ...DARK_SYSTEM_CASES.map((entry) => ({ ...entry, systemDark: true })),
  ].flatMap((entry) => KEYS.map((key) => ({ ...entry, key })))

  it.each(FIRST_KEYS)(
    "runs $name once with $key when the saved value is $before (system dark: $systemDark)",
    async ({ control, before, systemDark, theme, preference, key }) => {
      mockSystemDark(systemDark)
      if (before) window.localStorage.setItem("theme", before)
      const writes = vi.spyOn(window.Storage.prototype, "setItem")
      const { button, onRecoverableError } = startHydration(control)

      pressFocused(key)

      // Same task: nothing was awaited between hydrateRoot and here.
      expectTheme(theme, preference)
      expect(writes.mock.calls).toEqual([["theme", preference]])
      expect(button).toHaveFocus()

      await waitFor(() => expectControls(theme === "dark", preference === "system"))
      expectTheme(theme, preference)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(control()).toBe(button)
      expect(button).toHaveFocus()
      expect(screen.queryByRole("menu")).toBeNull()
      expect(onRecoverableError).not.toHaveBeenCalled()
    }
  )

  it.each(BLOCKED_STORAGE.flatMap((entry) => KEYS.map((key) => ({ ...entry, key }))))(
    "keeps the choice made with $key when $name is blocked",
    async ({ block, key }) => {
      block()
      const { button } = startHydration(themeSwitch)

      pressFocused(key)

      await waitFor(() => expectControls(true, false))
      expectTheme("dark", "dark")
      expect(button).toHaveFocus()
    }
  )

  it.each(KEYS)("follows a system change in the same task as Auto pressed with %j", async (key) => {
    window.localStorage.setItem("theme", "light")
    const system = mockSystemDark(false)
    startHydration(auto)

    pressFocused(key)
    system.setSystemDark(true)

    expectTheme("dark", "system")
    await waitFor(() => expectControls(true, true))
  })

  it.each(
    [
      { name: "switch", control: themeSwitch, preference: "light" },
      { name: "Auto", control: auto, preference: "system" },
    ].flatMap((entry) => KEYS.map((key) => ({ ...entry, key })))
  )(
    "follows the system while the island is held and then runs $name once with $key",
    async ({ control, preference, key }) => {
      const system = mockSystemDark(false)
      const writes = vi.spyOn(window.Storage.prototype, "setItem")
      const { button, island } = holdIsland(control)
      for (const dark of [true, false, true]) {
        system.setSystemDark(dark)
        expectTheme(dark ? "dark" : "light", "system")
        expectControls(dark, true)
        expect(button).toHaveFocus()
      }
      expect(systemListeners(system)).toBe(1)

      const onRecoverableError = hydrate(island)
      pressFocused(key)

      const following = preference === "system"
      const expectChoice = (dark: boolean) => {
        expectTheme(following && dark ? "dark" : "light", following ? "system" : "light")
        expectControls(following && dark, following)
      }
      await waitFor(() => expectChoice(true))
      expect(writes.mock.calls).toEqual([["theme", preference]])
      // The island took over from the head script: one listener, neither two nor none.
      expect(systemListeners(system)).toBe(1)
      for (const dark of [false, true]) {
        act(() => system.setSystemDark(dark))
        expectChoice(dark)
      }
      expect(control()).toBe(button)
      expect(button).toHaveFocus()
      expect(onRecoverableError).not.toHaveBeenCalled()

      act(() => reactRoot?.unmount())
      reactRoot = undefined
      expect(systemListeners(system)).toBe(0)
    }
  )

  it.each(
    [
      { name: "switch", control: themeSwitch },
      { name: "Auto", control: auto },
    ].flatMap((entry) =>
      KEYS.flatMap((key) =>
        [[true], [true, false], [true, false, true]].map((changes) => ({ ...entry, key, changes }))
      )
    )
  )(
    "tells the system changes $changes made before React commits and runs $name once with $key",
    async ({ name, control, key, changes }) => {
      const system = mockSystemDark(false)
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
      const writes = vi.spyOn(window.Storage.prototype, "setItem")
      const { handover, done } = waitForHandover()
      const { button, onRecoverableError } = startHydration(control)
      const expectSystem = (dark: boolean) => {
        expectTheme(dark ? "dark" : "light", "system")
        expectControls(dark, true)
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
      const preference = name === "Auto" ? "system" : "light"
      expect(writes.mock.calls).toEqual([["theme", preference]])
      expectTheme(name === "Auto" ? "dark" : "light", preference)
      expectControls(name === "Auto", name === "Auto")
      expect(control()).toBe(button)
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
    const { button, island } = holdIsland(themeSwitch)
    hydrate(island, () => system.setSystemDark(true))

    await done()
    await waitFor(() => expectControls(true, true))
    expectTheme("dark", "system")
    expect(button).toHaveFocus()
    expect(systemListeners(system)).toBe(1)
  })

  it("does not keep a system change that was undone before the commit", async () => {
    const system = mockSystemDark(false)
    const { done } = waitForHandover()
    const { island } = holdIsland(themeSwitch)
    const onRecoverableError = hydrate(island, () => {
      system.setSystemDark(true)
      expectControls(true, true)
      // The system is light again, but the head script has not been told yet.
      mockSystemDark(false)
    })

    await done()
    await waitFor(() => expectControls(false, true))
    expectTheme("light", "system")
    expect(onRecoverableError).not.toHaveBeenCalled()
  })

  it("leaves the controls to the mounted island", async () => {
    const system = mockSystemDark(false)
    const { done } = waitForHandover()
    const { island } = holdIsland(themeSwitch)
    hydrate(island)
    await done()

    // Only React may write from here on, and it has no reason to.
    themeSwitch().setAttribute("aria-checked", "mixed")
    auto().setAttribute("aria-pressed", "mixed")
    page?.append(document.createElement("i"))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(themeSwitch()).toHaveAttribute("aria-checked", "mixed")
    expect(auto()).toHaveAttribute("aria-pressed", "mixed")
    expect(systemListeners(system)).toBe(1)
  })

  it.each(["light", "dark"] as const)(
    "keeps the fixed %s theme when the system changes before and after the hydration",
    (fixed) => {
      window.localStorage.setItem("theme", fixed)
      const system = mockSystemDark(fixed === "light")
      const { island } = holdIsland(themeSwitch)
      const expectFixed = () => {
        for (const dark of [true, false, true]) {
          act(() => system.setSystemDark(dark))
          expectTheme(fixed, fixed)
          expectControls(fixed === "dark", false)
        }
      }
      expectFixed()
      expect(systemListeners(system)).toBe(0)
      act(() => void hydrate(island))
      expectFixed()
      expect(systemListeners(system)).toBe(1)
    }
  )

  it.each([
    { before: null, systemDark: false, checked: false, following: true },
    { before: null, systemDark: true, checked: true, following: true },
    { before: "dark", systemDark: false, checked: true, following: false },
    { before: "light", systemDark: true, checked: false, following: false },
  ])(
    "tells the real state before and after the island hydrates ($before, system dark: $systemDark)",
    ({ before, systemDark, checked, following }) => {
      mockSystemDark(systemDark)
      if (before) window.localStorage.setItem("theme", before)
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
      let onRecoverableError: ReturnType<typeof startHydration>["onRecoverableError"] | undefined
      act(() => {
        onRecoverableError = startHydration(themeSwitch).onRecoverableError
        // React has not run yet: this is what a screen reader finds while the island is held.
        expect(themeSwitch()).toHaveFocus()
        expectControls(checked, following)
      })

      expectControls(checked, following)
      expect(themeSwitch()).toHaveFocus()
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
