import { MoonIcon, SunIcon } from "lucide-react"

import { useTheme } from "./use-theme"

export interface ThemeToggleProps {
  /** Name of the switch, which is on in the dark theme. */
  readonly label: string
}

/**
 * The look comes from what the head script left on <html>, not from the React state: the server
 * markup is the same for everyone and is already right in the first paint. The same script
 * corrects the ARIA state, and the first render in the browser starts from what it left.
 */
export const ThemeToggle = ({ label }: ThemeToggleProps) => {
  const { theme, invertTheme } = useTheme()

  return (
    <button
      type="button"
      role="switch"
      aria-checked={theme === "dark"}
      aria-label={label}
      onClick={invertTheme}
      className="focus-visible:outline-foreground inline-flex h-11 w-13 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <span className="bg-muted-foreground dark:bg-primary flex h-7 w-13 items-center rounded-full p-0.5 outline outline-transparent">
        <span className="bg-background text-foreground flex size-6 items-center justify-center rounded-full outline outline-transparent dark:translate-x-6">
          <SunIcon aria-hidden="true" className="size-4 dark:hidden" />
          <MoonIcon aria-hidden="true" className="hidden size-4 dark:block" />
        </span>
      </span>
    </button>
  )
}
