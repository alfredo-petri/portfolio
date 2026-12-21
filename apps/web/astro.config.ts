import react from "@astrojs/react"
import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://alfredopetri.dev.br",
  output: "static",
  trailingSlash: "never",
  build: { format: "directory" },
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
