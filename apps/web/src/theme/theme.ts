export const THEME_STORAGE_KEY = "theme"

/** Sent to the document by the mounted island, which answers for the switch from then on. */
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

/** The choice behind the theme of the page, or `system` while there is none. */
export const pagePreference = (root: HTMLElement): ThemePreference =>
  parsePreference(root.dataset.themePreference ?? null)

/** Only a theme that differs from the system is a choice; the other one is to follow the system. */
export const choosePreference = (theme: ResolvedTheme, systemDark: boolean): ThemePreference =>
  theme === resolveTheme("system", systemDark) ? "system" : theme

/** The styles use the absence of the preference to know that no script ran. */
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
 * Runs inline in <head> before the first paint. It also corrects the ARIA state of the server
 * markup as soon as the parser adds the switch, before it can take the focus: the island may arrive
 * much later. It stops looking for it once found or at the end of the document. Until the mounted
 * island takes over, and not only until Astro removes `ssr`, which happens before React commits, it
 * follows the system while there is no choice and reads the choice again when the page comes back
 * from the page cache. It is serialized with toString(), so it must not reference anything outside
 * its own body, and repeats the event, the query and the style.
 */
export function initTheme(storageKey: string): void {
  let preference = "system"
  const load = () => {
    try {
      const saved = window.localStorage.getItem(storageKey)
      preference = saved === "light" || saved === "dark" ? saved : "system"
    } catch {
      // Storage can be blocked; the page keeps what it has, at first the theme of the system.
    }
  }
  const media = window.matchMedia("(prefers-color-scheme: dark)")
  const root = document.documentElement
  const show = () => {
    const dark = preference === "dark" || (preference === "system" && media.matches)
    root.classList.toggle("dark", dark)
    root.style.colorScheme = dark ? "dark" : "light"
    root.dataset.themePreference = preference
  }
  load()
  show()

  const markSwitch = () => {
    const toggle = document.querySelector('[data-theme-controls] [role="switch"]')
    toggle?.setAttribute("aria-checked", String(root.classList.contains("dark")))
    if (toggle) observer.disconnect()
  }
  const observer = new MutationObserver(markSwitch)
  observer.observe(root, { childList: true, subtree: true })
  const finish = () => {
    if (observer.takeRecords().length > 0) markSwitch()
    observer.disconnect()
  }
  document.addEventListener("DOMContentLoaded", finish, { once: true })

  const showAtOnce = () => {
    const style = document.createElement("style")
    style.textContent = "*,*::before,*::after{transition:none!important}"
    document.head.append(style)
    show()
    markSwitch()
    // The body may not exist yet.
    void window.getComputedStyle(document.body ?? root).opacity
    window.requestAnimationFrame(() => style.remove())
  }
  const follow = () => {
    if (preference === "system") showAtOnce()
  }
  const restore = ({ persisted }: PageTransitionEvent) => {
    if (!persisted) return
    load()
    showAtOnce()
  }
  media.addEventListener("change", follow)
  window.addEventListener("pageshow", restore)
  const release = () => {
    media.removeEventListener("change", follow)
    window.removeEventListener("pageshow", restore)
    observer.disconnect()
    // For the last time and still inside the first effect of the island: a change undone between
    // its first render and the commit leaves here a value that React does not know it has to fix.
    markSwitch()
  }
  document.addEventListener("theme:hydrated", release, { once: true })
}
