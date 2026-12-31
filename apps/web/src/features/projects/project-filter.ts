const PARAMETER = "tech"

/** Fills the `{name}` places of a label with numbers. */
export const fillLabel = (label: string, values: Readonly<Record<string, number>>): string =>
  label.replace(/\{(\w+)\}/g, (place, name: string) => String(values[name] ?? place))

/** An unknown technology is kept, because it has to show that there is no result (RP3). */
export const readTechnology = (url: URL): string | undefined =>
  url.searchParams.get(PARAMETER) || undefined

export const withTechnology = (url: URL, technology: string | undefined): URL => {
  const changed = new URL(url)
  if (technology === undefined) changed.searchParams.delete(PARAMETER)
  else changed.searchParams.set(PARAMETER, technology)
  return changed
}

/**
 * Turns on the filter of the project list. The projects and the texts come from the HTML of the
 * page, and the address is the only state, so sharing, going back and reloading all agree.
 */
export const mountProjectFilter = (): void => {
  const root = document.querySelector("[data-project-showcase]")
  const controls = root?.querySelector<HTMLElement>("[data-project-controls]")
  const select = root?.querySelector("select")
  const count = root?.querySelector<HTMLElement>("[data-project-count]")
  const empty = root?.querySelector<HTMLElement>("[data-project-empty]")
  if (!root || !controls || !select || !count || !empty) return

  const projects = [...root.querySelectorAll<HTMLElement>("[data-project]")].map((item) => ({
    item,
    stack: [...item.querySelectorAll("[data-tech]")].map((tech) => tech.getAttribute("data-tech")),
  }))

  const render = (): void => {
    const technology = readTechnology(new URL(window.location.href))
    const inFocus = [...projects.map(({ item }) => item), empty].find((part) =>
      part.contains(document.activeElement)
    )
    let shown = 0
    for (const { item, stack } of projects) {
      const matches = technology === undefined || stack.includes(technology)
      item.hidden = !matches
      if (matches) shown += 1
    }
    empty.hidden = shown > 0
    // An unknown technology has no option: the control stays blank instead of naming another one.
    const option = [...select.options].findIndex(({ value }) => value === (technology ?? ""))
    select.selectedIndex = option
    const label = count.getAttribute("data-project-count") ?? ""
    const numbers = fillLabel(label, { shown, total: projects.length })
    // Two technologies may have the same count, so the text names the one that is an option.
    const text = option > 0 ? `${numbers} · ${select.value}` : numbers
    // Writing the same text again could announce it on arrival.
    if (count.textContent?.trim() !== text) count.textContent = text
    // What had the focus may have just left the page, also by going back or forward.
    if (inFocus?.hidden) select.focus()
  }

  const choose = (technology: string | undefined): void => {
    window.history.pushState(null, "", withTechnology(new URL(window.location.href), technology))
    render()
  }

  select.addEventListener("change", () => choose(select.value || undefined))
  empty.querySelector("button")?.addEventListener("click", () => choose(undefined))
  window.addEventListener("popstate", render)
  controls.inert = false
  render()
}
