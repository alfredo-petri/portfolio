import en from "../../seo/en.json?raw"
import portuguese from "../../seo/pt-BR.json?raw"

import { assertUnchanged } from "../content/closed-error.ts"
import { differentSeo } from "./seo-checked.ts"
import { readSeo } from "./seo-texts.ts"

const texts = { en, "pt-BR": portuguese }
// Here every plugin already ended, and no value was read yet.
assertUnchanged("SEO texts", differentSeo(texts))

/**
 * Only for the frontmatter of the pages that are generated: `seo-origin.ts` stops a build where any other
 * script asks for these texts. As text, because a JSON import may print what it refuses.
 */
export const seo = readSeo(texts)
