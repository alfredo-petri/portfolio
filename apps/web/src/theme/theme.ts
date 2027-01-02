export const THEME_STORAGE_KEY = "theme"

/** Sent to the document by the mounted island, which answers for the controls from then on. */
export const THEME_HYDRATED_EVENT = "theme:hydrated"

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

export const shownTheme = (root: HTMLElement): ResolvedTheme =>
  root.classList.contains("dark") ? "dark" : "light"

export const followsSystem = (root: HTMLElement): boolean =>
  root.dataset.themePreference === "system"

/** The styles use the preference to mark Auto, and its absence to know that no script ran. */
export const applyTheme = (
  root: HTMLElement,
  theme: ResolvedTheme,
  preference: ThemePreference
): void => {
  root.classList.toggle("dark", theme === "dark")
  root.style.colorScheme = theme
  root.dataset.themePreference = preference
}

/**
 * Runs inline in <head> before the first paint. It also corrects the ARIA states of the server
 * markup as soon as the parser adds the controls, before they can take the focus: the island may
 * arrive much later. It stops looking for them at the controls or at the end of the document. In
 * Auto it also follows the system. Both end when the mounted island takes over, and not when Astro
 * removes `ssr`, which happens before React commits. It is serialized with toString(), so it must
 * not reference anything outside its own body, and repeats the event, the query and the style.
 */
export function initTheme(storageKey: string): void {
  let preference = "system"
  try {
    const saved = window.localStorage.getItem(storageKey)
    if (saved === "light" || saved === "dark") preference = saved
  } catch {
    // Storage can be blocked; the system preference still applies.
  }
  const media = window.matchMedia("(prefers-color-scheme: dark)")
  const root = document.documentElement
  const show = (dark: boolean) => {
    root.classList.toggle("dark", dark)
    root.style.colorScheme = dark ? "dark" : "light"
  }
  show(preference === "dark" || (preference === "system" && media.matches))
  root.dataset.themePreference = preference

  const markControls = () => {
    const controls = document.querySelector("[data-theme-controls]")
    const auto = controls?.querySelector("[aria-pressed]")
    controls
      ?.querySelector('[role="switch"]')
      ?.setAttribute("aria-checked", String(root.classList.contains("dark")))
    auto?.setAttribute("aria-pressed", String(root.dataset.themePreference === "system"))
    if (auto) observer.disconnect()
  }
  const observer = new MutationObserver(markControls)
  observer.observe(root, { childList: true, subtree: true })
  const finish = () => {
    if (observer.takeRecords().length > 0) markControls()
    observer.disconnect()
  }
  document.addEventListener("DOMContentLoaded", finish, { once: true })

  const follow = () => {
    const style = document.createElement("style")
    style.textContent = "*,*::before,*::after{transition:none!important}"
    document.head.append(style)
    show(media.matches)
    markControls()
    // The body may not exist yet.
    void window.getComputedStyle(document.body ?? root).opacity
    window.requestAnimationFrame(() => style.remove())
  }
  // A fixed theme can only change in the island, so nothing has to follow the system before it.
  if (preference === "system") media.addEventListener("change", follow)
  const release = () => {
    media.removeEventListener("change", follow)
    observer.disconnect()
    // For the last time and still inside the first effect of the island: a change undone between
    // its first render and the commit leaves here a value that React does not know it has to fix.
    markControls()
  }
  document.addEventListener("theme:hydrated", release, { once: true })
}
