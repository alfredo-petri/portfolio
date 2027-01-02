import { useCallback, useLayoutEffect, useRef, useState } from "react"

import {
  applyTheme,
  choosePreference,
  DARK_QUERY,
  pagePreference,
  parsePreference,
  type ResolvedTheme,
  resolveTheme,
  shownTheme,
  THEME_HYDRATED_EVENT,
  THEME_STORAGE_KEY,
  type ThemePreference,
} from "./theme"

const DISABLE_TRANSITIONS = "*,*::before,*::after{transition:none!important}"

/** The saved choice, or `undefined` when the storage cannot be read. */
const readPreference = (): ThemePreference | undefined => {
  try {
    return parsePreference(window.localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return undefined
  }
}

/** Saves the choice, or removes it to follow the system. Tells whether the storage took it. */
const savePreference = (preference: ThemePreference): boolean => {
  try {
    if (preference === "system") window.localStorage.removeItem(THEME_STORAGE_KEY)
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference)
    return true
  } catch {
    return false
  }
}

/** Mirrors next-themes' disableTransitionOnChange: no CSS transition runs while switching. */
const withoutTransitions = (change: () => void): void => {
  const style = document.createElement("style")
  style.textContent = DISABLE_TRANSITIONS
  document.head.append(style)
  change()
  // Force a style recalculation before the transitions come back.
  void window.getComputedStyle(document.body).opacity
  window.requestAnimationFrame(() => style.remove())
}

const systemPrefersDark = (): boolean => window.matchMedia(DARK_QUERY).matches

/**
 * The server knows neither the saved value nor the system. The browser starts from what the head
 * script left on the page, ARIA state included, so that its first render matches the markup.
 */
const initialTheme = (): ResolvedTheme =>
  typeof document === "undefined" ? "light" : shownTheme(document.documentElement)

export const useTheme = () => {
  const [theme, setTheme] = useState(initialTheme)
  // A choice that the storage refused stays on the page, also when the page cache brings it back.
  const unsaved = useRef(false)

  const update = useCallback((preference: ThemePreference) => {
    const root = document.documentElement
    const next = resolveTheme(preference, systemPrefersDark())
    setTheme(next)
    const apply = () => applyTheme(root, next, preference)
    if (shownTheme(root) === next) apply()
    else withoutTransitions(apply)
  }, [])

  // A layout effect, as the key press that makes React hydrate runs its handler right after the
  // commit: a later effect would read the saved value over the choice that was just made.
  // The listener comes first and stays with and without a choice, so that no system change is lost
  // between removing it and the next render. The head script leaves last, with the page right.
  useLayoutEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia(DARK_QUERY)
    const load = () => {
      const saved = unsaved.current ? undefined : readPreference()
      update(saved ?? pagePreference(root))
    }
    const follow = () => {
      if (pagePreference(root) === "system") update("system")
    }
    const restore = ({ persisted }: PageTransitionEvent) => {
      if (persisted) load()
    }
    media.addEventListener("change", follow)
    window.addEventListener("pageshow", restore)
    load()
    document.dispatchEvent(new Event(THEME_HYDRATED_EVENT))
    return () => {
      media.removeEventListener("change", follow)
      window.removeEventListener("pageshow", restore)
    }
  }, [update])

  /** Changes to the opposite of the theme on the page, which is what the person sees. */
  const invertTheme = useCallback(() => {
    const next = shownTheme(document.documentElement) === "dark" ? "light" : "dark"
    const preference = choosePreference(next, systemPrefersDark())
    unsaved.current = !savePreference(preference)
    update(preference)
  }, [update])

  return { theme, invertTheme }
}
