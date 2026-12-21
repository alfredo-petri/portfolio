import type { APIRoute } from "astro"

import { isIndexable, robotsTxt } from "@/site/build-info"

export const GET: APIRoute = ({ site }) =>
  new Response(robotsTxt(site ?? new URL("https://alfredopetri.dev.br"), isIndexable()), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  })
