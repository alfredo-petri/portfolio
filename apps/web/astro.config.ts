import node from "@astrojs/node"
import react from "@astrojs/react"
import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import { CANONICAL_ORIGIN, isExactOrigin, isLoopbackHttpOrigin } from "@portfolio/runtime-config"
import { defineConfig } from "astro/config"

const adapter = process.env.WEB_ADAPTER
if (adapter !== undefined && adapter !== "node") {
  throw new Error('Invalid WEB_ADAPTER: only "node" enables the Node adapter')
}
const nodeAdapter = adapter === "node"

const buildOrigin = (): string => {
  if (!nodeAdapter) return CANONICAL_ORIGIN
  const value = process.env.PUBLIC_ORIGIN
  if (
    !value ||
    !isExactOrigin(value) ||
    (value !== CANONICAL_ORIGIN && !isLoopbackHttpOrigin(value))
  ) {
    throw new Error(
      "Invalid PUBLIC_ORIGIN: the Node build requires the canonical HTTPS origin or an explicit loopback HTTP origin"
    )
  }
  return value
}

const site = buildOrigin()

export default defineConfig({
  site,
  output: "static",
  trailingSlash: "never",
  build: { format: "directory" },
  adapter: nodeAdapter ? node({ mode: "middleware" }) : undefined,
  ...(nodeAdapter ? { session: false } : {}),
  i18n: {
    defaultLocale: "en",
    locales: ["en", { path: "pt-br", codes: ["pt-BR"] }],
    routing: { prefixDefaultLocale: false },
  },
  integrations: [
    react(),
    sitemap({
      i18n: { defaultLocale: "en", locales: { en: "en", "pt-br": "pt-BR" } },
      filter: (page) => !page.endsWith("/404") && !page.endsWith("/404/"),
    }),
  ],
  vite: { plugins: [tailwindcss()] },
})
