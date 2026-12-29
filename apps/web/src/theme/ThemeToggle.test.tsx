// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import { applyTheme } from "./theme"
import { ThemeToggle } from "./ThemeToggle"

const LABELS = { label: "Theme", light: "Light", dark: "Dark", system: "System" }

const root = () => document.documentElement

beforeEach(() => {
  window.localStorage.clear()
  root().className = ""
  root().style.colorScheme = ""
  mockSystemDark(false)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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

const openWithKeyboard = async () => {
  const user = userEvent.setup()
  await user.tab()
  expect(screen.getByRole("button", { name: "Theme" })).toHaveFocus()
  await user.keyboard("{Enter}")
  return user
}

describe("ThemeToggle", () => {
  it("has an accessible name and opens with the keyboard", async () => {
    render(<ThemeToggle labels={LABELS} />)
    await openWithKeyboard()
    expect(await screen.findByRole("menuitemradio", { name: "Dark" })).toBeInTheDocument()
    expect(screen.getByRole("menuitemradio", { name: "System" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
  })

  it("applies and saves the chosen theme", async () => {
    render(<ThemeToggle labels={LABELS} />)
    const user = await openWithKeyboard()
    await user.click(await screen.findByRole("menuitemradio", { name: "Dark" }))

    expect(root()).toHaveClass("dark")
    expect(root().style.colorScheme).toBe("dark")
    expect(window.localStorage.getItem("theme")).toBe("dark")
  })

  it("restores a saved preference after hydration", async () => {
    window.localStorage.setItem("theme", "light")
    render(<ThemeToggle labels={LABELS} />)
    await openWithKeyboard()
    await waitFor(() =>
      expect(screen.getByRole("menuitemradio", { name: "Light" })).toHaveAttribute(
        "aria-checked",
        "true"
      )
    )
  })

  it("treats an invalid saved value as system", async () => {
    window.localStorage.setItem("theme", "sepia")
    render(<ThemeToggle labels={LABELS} />)
    await openWithKeyboard()
    expect(await screen.findByRole("menuitemradio", { name: "System" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
  })

  it("follows a system change without CSS transitions until the next frame", async () => {
    const system = mockSystemDark(false)
    const frames = captureFrames()
    render(<ThemeToggle labels={LABELS} />)
    await waitFor(() => expect(window.matchMedia).toHaveBeenCalled())

    act(() => system.setSystemDark(true))

    expect(root()).toHaveClass("dark")
    expect(transitionBlocker()).toBeDefined()
    frames.flush()
    expect(transitionBlocker()).toBeUndefined()
  })

  it("ignores system changes when a theme was chosen explicitly", async () => {
    window.localStorage.setItem("theme", "light")
    const system = mockSystemDark(false)
    render(<ThemeToggle labels={LABELS} />)
    await openWithKeyboard()
    await waitFor(() =>
      expect(screen.getByRole("menuitemradio", { name: "Light" })).toHaveAttribute(
        "aria-checked",
        "true"
      )
    )

    act(() => system.setSystemDark(true))

    expect(root()).not.toHaveClass("dark")
    expect(transitionBlocker()).toBeUndefined()
  })

  it("suspends CSS transitions while switching", async () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    render(<ThemeToggle labels={LABELS} />)
    const user = await openWithKeyboard()
    await user.click(await screen.findByRole("menuitemradio", { name: "Dark" }))

    const blocker = () =>
      [...document.head.querySelectorAll("style")].find((style) =>
        style.textContent?.includes("transition:none")
      )
    expect(blocker()).toBeDefined()
    frames.forEach((frame) => frame(0))
    expect(blocker()).toBeUndefined()
  })
})

describe("ThemeToggle keyboard focus", () => {
  let root: Root | undefined
  let island: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    island?.remove()
    root = undefined
    island = undefined
  })

  const item = (name: string) => screen.getByRole("menuitemradio", { name })

  /**
   * Starts hydrating the server markup and returns before React runs. An event dispatched right
   * away makes React hydrate while handling it, after the document capture listeners have run, so
   * whatever an effect adds to the document never sees that event.
   */
  const startHydration = () => {
    island = document.createElement("div")
    island.innerHTML = renderToString(<ThemeToggle labels={LABELS} />)
    document.body.append(island)
    const trigger = screen.getByRole("button", { name: "Theme" })
    trigger.focus()
    root = hydrateRoot(island, <ThemeToggle labels={LABELS} />)
    return trigger
  }

  const press = (target: Element, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))

  it.each(["Enter", " ", "ArrowDown"])(
    "focuses the first item when %j opens the menu while the island hydrates",
    async (key) => {
      const trigger = startHydration()
      press(trigger, key)

      await waitFor(() => expect(item("Light")).toHaveFocus())
    }
  )

  it("closes with Escape and focuses the first item again on reopening", async () => {
    const trigger = startHydration()
    press(trigger, "Enter")
    await waitFor(() => expect(item("Light")).toHaveFocus())
    const user = userEvent.setup()

    await user.keyboard("{ArrowDown}")
    await waitFor(() => expect(item("Dark")).toHaveFocus())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()

    await user.keyboard("{Enter}")
    await waitFor(() => expect(item("Light")).toHaveFocus())
    await user.keyboard("{ArrowDown}{Enter}")
    await waitFor(() => expect(window.localStorage.getItem("theme")).toBe("dark"))
  })

  it.each(["mouse", "touch"])(
    "leaves the focus on the menu when %s opens it while the island hydrates",
    async (pointerType) => {
      const trigger = startHydration()
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType, button: 0, bubbles: true, cancelable: true })
      )

      await waitFor(() => expect(screen.getByRole("menu")).toHaveFocus())
    }
  )

  it("does not treat a pointer reopening as keyboard after a keyboard one", async () => {
    render(<ThemeToggle labels={LABELS} />)
    const user = await openWithKeyboard()
    await waitFor(() => expect(item("Light")).toHaveFocus())
    await user.keyboard("{Escape}")

    await user.click(screen.getByRole("button", { name: "Theme" }))

    await waitFor(() => expect(screen.getByRole("menu")).toHaveFocus())
  })

  it("does not move the focus back to the first item when the mouse leaves another", async () => {
    render(<ThemeToggle labels={LABELS} />)
    const user = await openWithKeyboard()
    await waitFor(() => expect(item("Light")).toHaveFocus())

    await user.hover(item("Dark"))
    expect(item("Dark")).toHaveFocus()
    await user.hover(screen.getByRole("menu"))

    expect(screen.getByRole("menu")).toHaveFocus()
  })
})

describe("ThemeToggle test isolation", () => {
  // Runs before the shared beforeEach, as a theme left behind by a previous test would.
  beforeAll(() => {
    applyTheme(root(), "dark")
    window.localStorage.setItem("theme", "dark")
  })

  it("starts each test without the theme of the previous one", () => {
    expect(root()).not.toHaveClass("dark")
    expect(root().style.colorScheme).toBe("")
    expect(window.localStorage.getItem("theme")).toBeNull()
  })
})
