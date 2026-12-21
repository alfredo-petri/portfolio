export const THEME_STORAGE_KEY = "theme"

export const THEME_PREFERENCES = ["light", "dark", "system"] as const

export type ThemePreference = (typeof THEME_PREFERENCES)[number]

export type ResolvedTheme = Exclude<ThemePreference, "system">

export const DARK_QUERY = "(prefers-color-scheme: dark)"

const isPreference = (value: string | null): value is ThemePreference =>
  (THEME_PREFERENCES as readonly (string | null)[]).includes(value)

export const parsePreference = (value: string | null): ThemePreference =>
  isPreference(value) ? value : "system"

export const resolveTheme = (preference: ThemePreference, systemDark: boolean): ResolvedTheme =>
  preference === "system" ? (systemDark ? "dark" : "light") : preference

export const applyTheme = (root: HTMLElement, theme: ResolvedTheme): void => {
  root.classList.toggle("dark", theme === "dark")
  root.style.colorScheme = theme
}

/**
 * Runs inline in <head> before the first paint. It is serialized with toString(), so it must not
 * reference anything outside its own body.
 */
export function initTheme(storageKey: string): void {
  let preference: string | null = null
  try {
    preference = window.localStorage.getItem(storageKey)
  } catch {
    // Storage can be blocked; the system preference still applies.
  }
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches
  const dark = preference === "dark" || (preference !== "light" && systemDark)
  const root = document.documentElement
  root.classList.toggle("dark", dark)
  root.style.colorScheme = dark ? "dark" : "light"
}
