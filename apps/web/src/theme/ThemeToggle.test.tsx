// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { mockSystemDark } from "@/test/match-media"

import { ThemeToggle } from "./ThemeToggle"

const LABELS = { label: "Theme", light: "Light", dark: "Dark", system: "System" }

const root = () => document.documentElement

beforeEach(() => {
  window.localStorage.clear()
  root().className = ""
  mockSystemDark(false)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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
