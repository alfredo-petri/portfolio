import { CheckIcon, MoonIcon, SunIcon } from "lucide-react"
import { useCallback } from "react"

import type { ThemePreference } from "./theme"
import { useTheme } from "./use-theme"

export interface ThemeToggleProps {
  /** `label` names the switch, which is on in the dark theme, and `system` names Auto. */
  readonly labels: Readonly<Record<ThemePreference | "label", string>>
}

const CONTROL =
  "group inline-flex h-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground"

/**
 * The look comes from what the head script left on <html>, not from the React state: the server
 * markup is the same for everyone and is already right in the first paint. The same script
 * corrects the ARIA states, and the first render in the browser starts from what it left.
 */
export const ThemeToggle = ({ labels }: ThemeToggleProps) => {
  const { preference, theme, setPreference, invertTheme } = useTheme()
  const followSystem = useCallback(() => setPreference("system"), [setPreference])

  return (
    <div className="flex items-center">
      <button
        type="button"
        role="switch"
        aria-checked={theme === "dark"}
        aria-label={labels.label}
        onClick={invertTheme}
        className={`${CONTROL} w-12`}
      >
        <span className="bg-muted-foreground dark:bg-primary flex h-7 w-11 items-center rounded-full p-0.5 outline outline-transparent">
          <span className="bg-background text-foreground flex size-6 items-center justify-center rounded-full outline outline-transparent dark:translate-x-4">
            <SunIcon aria-hidden="true" className="size-4 dark:hidden" />
            <MoonIcon aria-hidden="true" className="hidden size-4 dark:block" />
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-pressed={preference === "system"}
        onClick={followSystem}
        className={`${CONTROL} text-foreground min-w-11 px-0.5 text-xs font-medium`}
      >
        <span className="theme-auto:bg-muted theme-auto:ring-border flex h-7 items-center gap-0.5 rounded-full px-1 ring-1 ring-transparent ring-inset group-hover:underline">
          <CheckIcon aria-hidden="true" className="theme-auto:visible invisible size-3" />
          {labels.system}
        </span>
      </button>
    </div>
  )
}
