import type { Locator } from "@playwright/test"

/**
 * WCAG contrast ratio between an element's text color and its effective background, computed in
 * the browser. axe-core leaves color-contrast "inapplicable" on these pages in some runs, so the
 * critical text is measured directly as well.
 */
export const contrastRatio = (locator: Locator) =>
  locator.evaluate((element) => {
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
      luminance(toRgba(getComputedStyle(element).color)),
      luminance(background(element)),
    ].sort((a, b) => b - a)
    return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05)
  })
