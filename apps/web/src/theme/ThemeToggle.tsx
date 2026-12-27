import { MoonIcon, SunIcon } from "lucide-react"
import { type FocusEvent, type KeyboardEvent, useCallback, useRef } from "react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

import { parsePreference, THEME_PREFERENCES, type ThemePreference } from "./theme"
import { useTheme } from "./use-theme"

export interface ThemeToggleProps {
  readonly labels: Readonly<Record<ThemePreference | "label", string>>
}

const OPENING_KEYS = ["Enter", " ", "ArrowDown"]

export const ThemeToggle = ({ labels }: ThemeToggleProps) => {
  const { preference, setPreference } = useTheme()
  const select = useCallback(
    (value: string) => setPreference(parsePreference(value)),
    [setPreference]
  )

  // Radix learns the input modality from a document listener added by an effect. The key press that
  // makes React hydrate the island opens the menu before that listener can see it.
  const openedByKeyboard = useRef(false)
  const markKeyboard = useCallback((event: KeyboardEvent) => {
    if (OPENING_KEYS.includes(event.key)) openedByKeyboard.current = true
  }, [])
  const focusFirstItem = useCallback((event: FocusEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || !openedByKeyboard.current) return
    // Once per opening: the menu takes the focus back when the mouse leaves an item.
    openedByKeyboard.current = false
    event.currentTarget
      .querySelector<HTMLElement>('[role="menuitemradio"]:not([data-disabled])')
      ?.focus({ preventScroll: true })
  }, [])

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild onKeyDown={markKeyboard}>
        <Button variant="ghost" size="icon" aria-label={labels.label}>
          <SunIcon aria-hidden="true" className="dark:hidden" />
          <MoonIcon aria-hidden="true" className="hidden dark:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onFocus={focusFirstItem}>
        <DropdownMenuRadioGroup value={preference} onValueChange={select}>
          {THEME_PREFERENCES.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {labels[option]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
