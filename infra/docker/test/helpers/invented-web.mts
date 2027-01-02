// An invented web for the unit tests of its proofs (Spec 005, CA-48): the texts of two contents, the files that a
// build would write of each one, and an image as Docker saves it. Nothing here is of the site.
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { TestContext } from "node:test"
import { gzipSync, zstdCompressSync } from "node:zlib"

import { readContent } from "../../../../apps/web/src/content/read.ts"
import { serializePages } from "../../../../apps/web/src/server/pages.ts"
import { jsonForScript } from "../../../../apps/web/src/site/seo.ts"
import { emptyContent } from "../../../../apps/web/src/test/content.ts"
import { inventedSeo } from "../../../../apps/web/src/test/seo.ts"
import type { Origin } from "./web-texts.mts"

export const SITE = "https://alfredopetri.dev.br"
export const LOCALES = ["en", "pt-BR"] as const
export const FIELDS = ["heading", "title", "description"] as const

export const directory = (t: TestContext): string => {
  const path = mkdtempSync(join(tmpdir(), "portfolio-web-origins-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
export const write = (root: string, files: Readonly<Record<string, string | Buffer>>): string => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), content)
  }
  return root
}

type Files = Partial<ReturnType<typeof emptyContent>>
const contentOf = (files: Files = {}) => {
  const all = { ...emptyContent(), ...files }
  const text = (name: keyof typeof all) => JSON.stringify(all[name])
  const { profile, experience, projects, site } = {
    ...{ profile: text("profile"), experience: text("experience") },
    ...{ projects: text("projects"), site: text("site") },
  }
  return readContent({ profile, experience, projects, site }, new Date())
}
export const originOf = (source: "site" | "test", files?: Files): Origin => ({
  source,
  seo: inventedSeo(source),
  content: contentOf(files),
})
export const HOSTILE = `Ação & "aspas" 'simples' <b>\u{1F600}</b> </script>`
export const hostile = (origin: Origin): Origin => {
  const textsOf = (locale: (typeof LOCALES)[number]) => {
    const { heading, title, description } = origin.seo[locale].home
    const home = {
      heading: `${heading} ${HOSTILE}`,
      title: `${title} ${HOSTILE}`,
      description: `${description} ${HOSTILE}`,
    }
    return { locale, home }
  }
  return { ...origin, seo: { en: textsOf("en"), "pt-BR": textsOf("pt-BR") } }
}

export const inText = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;")
    .replaceAll('"', "&quot;")
export const inAttribute = (text: string) => text.replaceAll("&", "&#38;").replaceAll('"', "&#34;")

// A page as the build writes it.
export const homeOf = (
  { seo }: Origin,
  locale: (typeof LOCALES)[number],
  body = "",
  site = SITE
): string => {
  const { heading, title, description } = seo[locale].home
  const canonical = `${site}${locale === "en" ? "/" : "/pt-br"}`
  const metas = [
    ["name", "description", description],
    ["property", "og:site_name", title],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
  ].map(([key, name, text]) => `<meta ${key}="${name}" content="${inAttribute(text ?? "")}">`)
  const data = jsonForScript({
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: title,
    url: canonical,
    inLanguage: locale,
  })
  return [
    `<html lang="${locale}"><head><title>${inText(title)}</title>${metas.join("")}`,
    `<link rel="canonical" href="${canonical}"><link rel="stylesheet" href="/_astro/a.css">`,
    `<script type="application/ld+json">${data}</script></head><body><a href="/pt-br">a</a>`,
    `<main><h1>${inText(heading)}</h1>${body}</main><footer><p>${inText(title)}</p></footer>`,
    `<script type="module" src="/_astro/a.js"></script></body></html>`,
  ].join("")
}
export const MISSING = [
  '<html lang="en"><head><meta name="robots" content="noindex">',
  "<title>Page not found · Página não encontrada</title></head><body>",
  '<h1> Page not found </h1><h1>Página não encontrada</h1><a href="/">a</a></body></html>',
].join("")
export const PAGES = serializePages({
  home: { en: "/", "pt-BR": "/pt-br" },
  ...{ about: {}, experience: {}, projects: {}, blog: {}, contact: {} },
})
export const distOf = (origin: Origin): Record<string, string | Buffer> => ({
  "client/index.html": homeOf(origin, "en"),
  "client/pt-br/index.html": homeOf(origin, "pt-BR"),
  "client/404.html": MISSING,
  "client/_astro/a.css": "a{}",
  "client/_astro/a.js": "console.log(1)",
  "client/favicon.ico": Buffer.from([0, 1, 2]),
  "server/main.js": "export {}",
  "server/entry.mjs": "export {}",
  "server/pages.json": PAGES,
})

const sha256 = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`

export type Entry = { name: string; content: string; type?: string }
const entry = ({ name, content, type = "0" }: Entry): Buffer => {
  const bytes = Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0)
  header.write("0000644\0", 100)
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124)
  header.write("        ", 148)
  header.write(type, 156)
  header.write("ustar\0" + "00", 257)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148)
  const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512)
  bytes.copy(padded)
  return Buffer.concat([header, padded])
}
export const tar = (...entries: Entry[]): Buffer =>
  Buffer.concat([...entries.map(entry), Buffer.alloc(1024)])
// A name that does not fit is in an entry before its own, and the short one says nothing.
export const long = (name: string, content: string, short: string): Entry[] => {
  const record = ` path=${name}\n`
  const size = record.length + 3
  return [
    { name: "PaxHeaders.0/a", type: "x", content: `${size}${record}` },
    { name: short, content },
  ]
}

export const save = (
  t: TestContext,
  layers: readonly Buffer[],
  labels: object = {},
  // The configuration as another writer would have it, before its digest.
  rewrite = (config: string): string => config
) => {
  const root = directory(t)
  const put = (bytes: Buffer): string => {
    const name = `blobs/sha256/${sha256(bytes).slice(7)}`
    write(root, { [name]: bytes })
    return name
  }
  const config = Buffer.from(
    rewrite(
      JSON.stringify({
        config: { Labels: labels },
        rootfs: { type: "layers", diff_ids: layers.map(sha256) },
      })
    )
  )
  // Each way in which Docker may keep one.
  const ways = [gzipSync, zstdCompressSync, (bytes: Buffer) => bytes]
  const Layers = layers.map((layer, index) =>
    put(Buffer.from((ways[index % 3] ?? gzipSync)(layer)))
  )
  write(root, {
    "manifest.json": JSON.stringify([{ Config: put(config), RepoTags: null, Layers }]),
  })
  return { root, id: sha256(config) }
}
export const appOf = (origin: Origin): Entry[] =>
  Object.entries(distOf(origin)).map(([name, content]) => ({
    name: `app/dist/${name}`,
    content: content.toString(),
  }))
