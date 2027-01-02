import { getContainerRenderer } from "@astrojs/react/container-renderer"
import { experimental_AstroContainer as AstroContainer } from "astro/container"
import { loadRenderers } from "astro:container"
import type { AstroComponentFactory } from "astro/runtime/server/index.js"
import { Window } from "happy-dom"

export const SITE = "https://alfredopetri.dev.br"

/** The HTML of a page or component, as the Container API writes it. */
export const renderHtml = async (
  page: AstroComponentFactory,
  path: string,
  props: Record<string, unknown> = {}
) => {
  const renderers = await loadRenderers([getContainerRenderer()])
  const container = await AstroContainer.create({ astroConfig: { site: SITE }, renderers })
  return container.renderToString(page, { props, request: new Request(new URL(path, SITE)) })
}

/**
 * Parses that HTML with Happy DOM. The test itself runs in Node: under a DOM environment Vite resolves browser
 * builds and the container cannot render.
 */
export const renderPage = async (...page: Parameters<typeof renderHtml>) => {
  const html = await renderHtml(...page)
  const { DOMParser } = new Window({ url: SITE })
  return new DOMParser().parseFromString(html, "text/html")
}

export type RenderedPage = Awaited<ReturnType<typeof renderPage>>
