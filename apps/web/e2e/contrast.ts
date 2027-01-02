import type { Locator } from "@playwright/test"

/**
 * WCAG contrast ratio between an element's text color and its effective background, computed in
 * the browser. axe-core leaves color-contrast "inapplicable" on these pages in some runs, so the
 * critical text is measured directly as well. With `surface`, it compares the background of the
 * element itself, as the track of a switch, with what is behind it.
 */
export const contrastRatio = (locator: Locator, surface = false) =>
  locator.evaluate((element, ofSurface) => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context) throw new Error("No 2D canvas context")
    const toRgba = (color: string) => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data]
    }
    const background = (node: Element | null): number[] => {
      for (let current = node; current; current = current.parentElement) {
        const rgba = toRgba(getComputedStyle(current).backgroundColor)
        if ((rgba[3] ?? 0) > 0) return rgba
      }
      return [255, 255, 255, 255]
    }
    const luminance = ([r = 0, g = 0, b = 0]: number[]) => {
      const channel = (value: number) => {
        const c = value / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    }
    const [lighter, darker] = [
      luminance(ofSurface ? background(element) : toRgba(getComputedStyle(element).color)),
      luminance(background(ofSurface ? element.parentElement : element)),
    ].sort((a, b) => b - a)
    return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05)
  }, surface)

export interface IndicatorContrast {
  readonly kind: "outline" | "box-shadow"
  readonly width: number
  readonly color: string
  readonly againstElement: number
  readonly againstAncestor: number
}

/**
 * Measures the visible focus indicator of the given element against the background directly
 * behind the element and against the nearest opaque ancestor background. Supports `outline`
 * and `box-shadow` (Tailwind ring); transparent colors are composited and every shadow whose
 * color is the plain background (the ring offset) is skipped.
 */
export const focusIndicatorContrasts = (locator: Locator): Promise<IndicatorContrast[]> =>
  locator.evaluate((element) => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context) throw new Error("No 2D canvas context")
    const toRgba = (color: string): number[] => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = "#000000"
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data]
    }
    const over = (foreground: number[], background: number[]) => {
      const alpha = (foreground[3] ?? 0) / 255
      return [0, 1, 2].map((i) => (foreground[i] ?? 0) * alpha + (background[i] ?? 0) * (1 - alpha))
    }
    const opaqueBackground = (node: Element | null): number[] | null => {
      for (let current = node; current; current = current.parentElement) {
        const rgba = toRgba(getComputedStyle(current).backgroundColor)
        if ((rgba[3] ?? 0) >= 255) return rgba
        if ((rgba[3] ?? 0) > 0) {
          const behind = opaqueBackground(current.parentElement) ?? [255, 255, 255, 255]
          return [...over(rgba, behind), 255]
        }
      }
      return null
    }
    const elementBackground = opaqueBackground(element) ?? [255, 255, 255, 255]
    const ancestorBackground = opaqueBackground(element.parentElement) ?? [255, 255, 255, 255]
    const luminance = ([r = 0, g = 0, b = 0]: number[]) => {
      const channel = (value: number) => {
        const c = value / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    }
    const ratio = (a: number[], b: number[]) => {
      const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05)
    }
    const same = (a: number[], b: number[]) =>
      a.slice(0, 3).every((v, i) => Math.abs(v - (b[i] ?? 0)) < 2)

    const results: IndicatorContrast[] = []
    const style = getComputedStyle(element)
    const record = (kind: IndicatorContrast["kind"], color: string, width: number) => {
      const rgba = toRgba(color)
      const onElement = over(rgba, elementBackground)
      const onAncestor = over(rgba, ancestorBackground)
      results.push({
        kind,
        width,
        color,
        againstElement: ratio(onElement, elementBackground),
        againstAncestor: ratio(onAncestor, ancestorBackground),
      })
    }

    const outlineWidth = parseFloat(style.outlineWidth) || 0
    if (style.outlineStyle !== "none" && outlineWidth > 0) {
      record("outline", style.outlineColor, outlineWidth)
    }

    if (style.boxShadow && style.boxShadow !== "none") {
      for (const part of style.boxShadow.split(/,(?![^(]*\))/)) {
        const lengths = [...part.matchAll(/(-?[\d.]+)px/g)].map((match) => Number(match[1]))
        const color = part.replace(/(-?[\d.]+px\s*)+$/, "").trim()
        const spread = lengths.length >= 4 ? lengths[lengths.length - 1] : lengths[2]
        if (!color || !spread || spread <= 0) continue
        // A ring offset paints the page background again; it is not the indicator itself.
        if (same(toRgba(color), elementBackground) || same(toRgba(color), ancestorBackground))
          continue
        record("box-shadow", color, spread)
      }
    }
    return results
  })
