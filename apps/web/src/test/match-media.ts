import { vi } from "vitest"

const DARK_QUERY = "(prefers-color-scheme: dark)"

/**
 * Replaces window.matchMedia with a controllable `(prefers-color-scheme: dark)` result.
 * `setSystemDark` changes the result and notifies the registered `change` listeners.
 */
export const mockSystemDark = (initial: boolean) => {
  let dark = initial
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  const spy = vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string): MediaQueryList => ({
      get matches() {
        return dark && query === DARK_QUERY
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn((_type: string, listener: (event: MediaQueryListEvent) => void) => {
        listeners.add(listener)
      }),
      removeEventListener: vi.fn(
        (_type: string, listener: (event: MediaQueryListEvent) => void) => {
          listeners.delete(listener)
        }
      ),
      dispatchEvent: vi.fn(() => true),
    })
  )
  const setSystemDark = (next: boolean) => {
    dark = next
    const event = new window.MediaQueryListEvent("change", { matches: next, media: DARK_QUERY })
    listeners.forEach((listener) => listener(event))
  }
  return { spy, setSystemDark }
}
