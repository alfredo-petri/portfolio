import { getContainerRenderer } from "@astrojs/react/container-renderer"
import { experimental_AstroContainer as AstroContainer } from "astro/container"
import { loadRenderers } from "astro:container"
import type { AstroComponentFactory } from "astro/runtime/server/index.js"
import { Window } from "happy-dom"

const SITE = "https://alfredopetri.dev.br"

/**
 * Renders a page or component with the Container API and parses it with Happy DOM. The test itself runs in
 * Node: under a DOM environment Vite resolves browser builds and the container cannot render.
 */
export const renderPage = async (
  page: AstroComponentFactory,
  path: string,
  props: Record<string, unknown> = {}
) => {
  const renderers = await loadRenderers([getContainerRenderer()])
  const container = await AstroContainer.create({ astroConfig: { site: SITE }, renderers })
  const html = await container.renderToString(page, {
    props,
    request: new Request(new URL(path, SITE)),
  })
  const { DOMParser } = new Window({ url: SITE })
  return new DOMParser().parseFromString(html, "text/html")
}

export type RenderedPage = Awaited<ReturnType<typeof renderPage>>
