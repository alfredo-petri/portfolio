// Writes the hashes by which the isolated build knows the test content and its SEO texts (Spec 005, CA-40
// and CA-48), each in a record of its own. Unit tests fail when the files and the versioned hashes diverge.
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"

import { digestsOf } from "../src/content/origin.ts"
import { openSeoFiles, seoDigestsOf } from "../src/site/seo-origin.ts"
import { readSeo } from "../src/site/seo-texts.ts"
import { TEST_SEO } from "../src/test/seo.ts"
import { testContentFiles } from "../src/test/test-content.ts"

const write = (name: string, digests: object): void => {
  const path = resolve(import.meta.dirname, "../src", name)
  writeFileSync(path, `${JSON.stringify(digests, null, 2)}\n`)
  console.log(`wrote ${path}`)
}
write("content/test-content-digests.json", digestsOf(testContentFiles()))

const seo = openSeoFiles(TEST_SEO)
readSeo(seo)
const { en = "", "pt-BR": portuguese = "" } = seo
write("site/test-seo-digests.json", seoDigestsOf({ en, "pt-BR": portuguese }))
