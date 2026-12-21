import { MoonIcon, SunIcon } from "lucide-react"
import { useCallback } from "react"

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

export const ThemeToggle = ({ labels }: ThemeToggleProps) => {
  const { preference, setPreference } = useTheme()
  const select = useCallback(
    (value: string) => setPreference(parsePreference(value)),
    [setPreference]
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={labels.label}>
          <SunIcon aria-hidden="true" className="dark:hidden" />
          <MoonIcon aria-hidden="true" className="hidden dark:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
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
