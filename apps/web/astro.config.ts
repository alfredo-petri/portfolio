import react from "@astrojs/react"
import { defineConfig } from "astro/config"

export default defineConfig({
  site: "https://alfredopetri.dev.br",
  output: "static",
  trailingSlash: "never",
  integrations: [react()],
})
