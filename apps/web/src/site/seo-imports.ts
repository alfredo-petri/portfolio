import { resolve } from "node:path"

import { rawImports } from "../content/raw-imports.ts"
import { LOCALES, type Locale } from "../i18n/routes.ts"

const BINDINGS: Record<Locale, string> = { en: "en", "pt-BR": "portuguese" }

export const seoImports = (folder: string) =>
  rawImports({
    namespace: "seo",
    folder,
    consumer: resolve(folder, "../src/site/seo-files.ts"),
    names: LOCALES,
    binding: (locale) => BINDINGS[locale],
    refusal: "SEO texts were imported from another place or in another way",
  })
