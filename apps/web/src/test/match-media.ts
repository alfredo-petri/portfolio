import { vi } from "vitest"

/** Replaces window.matchMedia with a static result for `(prefers-color-scheme: dark)`. */
export const mockSystemDark = (dark: boolean) =>
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string): MediaQueryList => ({
      matches: dark && query === "(prefers-color-scheme: dark)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    })
  )
