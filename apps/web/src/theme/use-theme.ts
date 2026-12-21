import { useCallback, useEffect, useState } from "react"

import {
  applyTheme,
  DARK_QUERY,
  parsePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  type ThemePreference,
} from "./theme"

const DISABLE_TRANSITIONS = "*,*::before,*::after{transition:none!important}"

const readPreference = (): ThemePreference => {
  try {
    return parsePreference(window.localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return "system"
  }
}

const writePreference = (preference: ThemePreference): void => {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference)
  } catch {
    // Storage can be blocked; the choice still applies to the current page.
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

export const useTheme = () => {
  // Starts as "system" to match the server render; the saved value is read after hydration.
  const [preference, setPreferenceState] = useState<ThemePreference>("system")

  useEffect(() => {
    setPreferenceState(readPreference())
  }, [])

  useEffect(() => {
    if (preference !== "system") return
    const media = window.matchMedia(DARK_QUERY)
    const follow = () =>
      withoutTransitions(() =>
        applyTheme(document.documentElement, resolveTheme("system", media.matches))
      )
    media.addEventListener("change", follow)
    return () => media.removeEventListener("change", follow)
  }, [preference])

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next)
    writePreference(next)
    withoutTransitions(() =>
      applyTheme(document.documentElement, resolveTheme(next, systemPrefersDark()))
    )
  }, [])

  return { preference, setPreference }
}
