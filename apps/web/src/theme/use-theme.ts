import { useCallback, useLayoutEffect, useState } from "react"

import {
  applyTheme,
  DARK_QUERY,
  followsSystem,
  parsePreference,
  type ResolvedTheme,
  resolveTheme,
  shownTheme,
  THEME_HYDRATED_EVENT,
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

interface ThemeState {
  readonly preference: ThemePreference
  readonly theme: ResolvedTheme
}

/** What the server renders, as it knows neither the saved value nor the system. */
const SERVER_STATE: ThemeState = { preference: "system", theme: "light" }

/**
 * What the head script left on the page, ARIA states included, so that the first render of the
 * browser matches the markup that it hydrates.
 */
const initialState = (): ThemeState => {
  if (typeof document === "undefined") return SERVER_STATE
  const root = document.documentElement
  return {
    preference: parsePreference(root.dataset.themePreference ?? null),
    theme: shownTheme(root),
  }
}

const stateOf = (preference: ThemePreference): ThemeState => ({
  preference,
  theme: resolveTheme(preference, window.matchMedia(DARK_QUERY).matches),
})

const show = ({ preference, theme }: ThemeState): void => {
  const root = document.documentElement
  const apply = () => applyTheme(root, theme, preference)
  if (shownTheme(root) === theme) apply()
  else withoutTransitions(apply)
}

export const useTheme = () => {
  const [state, setState] = useState(initialState)

  const update = useCallback((preference: ThemePreference) => {
    const next = stateOf(preference)
    setState(next)
    show(next)
  }, [])

  // A layout effect, as the key press that makes React hydrate runs its handler right after the
  // commit: a later effect would read the saved value over the choice that was just made.
  // The listener comes first and stays in every preference, so that no system change is lost
  // between choosing Auto and the next render. The head script leaves last, with the page right.
  useLayoutEffect(() => {
    const media = window.matchMedia(DARK_QUERY)
    const follow = () => {
      if (followsSystem(document.documentElement)) update("system")
    }
    media.addEventListener("change", follow)
    update(readPreference())
    document.dispatchEvent(new Event(THEME_HYDRATED_EVENT))
    return () => media.removeEventListener("change", follow)
  }, [update])

  const setPreference = useCallback(
    (next: ThemePreference) => {
      writePreference(next)
      update(next)
    },
    [update]
  )

  /** Fixes the opposite of the theme on the page, which is what the person sees. */
  const invertTheme = useCallback(
    () => setPreference(shownTheme(document.documentElement) === "dark" ? "light" : "dark"),
    [setPreference]
  )

  return { ...state, setPreference, invertTheme }
}
