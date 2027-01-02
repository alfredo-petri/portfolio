import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { isAbsolute, relative, resolve, sep } from "node:path"

import type { ViteUserConfig } from "astro"

import { named, sha256 } from "../content/consumed.ts"
import { soughtOf } from "../content/text-matches.ts"
import { readings } from "../content/text-readings.ts"
import { LOCALES, type Locale } from "../i18n/routes.ts"
import {
  DATA_URL_PROBLEM,
  inspectDataUrls,
  isDataUrlProblem,
  isJsonBase64DataUrl,
  writtenDataUrlsIn,
} from "./data-urls.ts"
import { type SeoDigests, TEST_SEO_SENTINEL } from "./seo-origin.ts"
import { seoError, type SiteSeo } from "./seo-texts.ts"
import {
  inlineMapsIn,
  inspectSourceMaps,
  isSourceMapProblem,
  SOURCE_MAP_PROBLEM,
} from "./source-maps.ts"

type ViteBuildApp = NonNullable<NonNullable<ViteUserConfig["builder"]>["buildApp"]>
type ViteConfig = Parameters<ViteBuildApp>[0]["config"]
type VitePlugin = ViteConfig["plugins"][number]
type Alias = ViteConfig["resolve"]["alias"][number]
type AliasResolver = Extract<Alias["customResolver"], (...args: never) => unknown>
type AsyncAliasResolver = (
  this: ThisParameterType<AliasResolver>,
  ...args: Parameters<AliasResolver>
) => Promise<ReturnType<AliasResolver>>
type BundleFile =
  | {
      readonly type: "chunk"
      readonly code: string
      readonly moduleIds?: readonly string[]
      readonly map?: unknown
      readonly sourcemapFileName?: string | null
    }
  | {
      readonly type: "asset"
      readonly fileName: string
      readonly originalFileNames: readonly string[]
      readonly source: string | Uint8Array
    }

const SEO_PATHS = new Map<string, Locale>(
  LOCALES.flatMap((locale) => [
    [`seo/${locale}.json`, locale] as const,
    [`test/seo/${locale}.json`, locale] as const,
  ])
)

const mapTextChecks = (texts: SiteSeo | undefined, common: readonly string[]) =>
  LOCALES.map((locale) => ({
    locale,
    sought: texts
      ? soughtOf(
          Object.entries(texts[locale].home).map(([key, text]) => ({ key, place: key, text })),
          common
        ).sought
      : [],
  }))

/** Vite has already resolved the file. Queries and fragments do not change its identity. */
export const seoFileOf = (root: string, id: string): Locale | undefined => {
  const file = id.split(/[?#]/, 1)[0] ?? ""
  return isAbsolute(file) ? SEO_PATHS.get(relative(root, file).split(sep).join("/")) : undefined
}

/** Checks whole files and Vite's JSON data URLs; only the texts of maps also need text matching. */
export const seoAssetsIn = (
  root: string,
  environment: string,
  files: Iterable<BundleFile>,
  digests: readonly SeoDigests[],
  reads: Iterable<string> = [],
  texts?: SiteSeo,
  common: readonly string[] = []
): Locale[] => {
  const found = new Set<Locale>()
  const add = (locale: Locale | undefined) => {
    if (locale) found.add(locale)
  }
  const checkBytes = (bytes: string | Uint8Array) => {
    const hash = sha256(bytes)
    for (const locale of LOCALES) {
      if (digests.some((origin) => origin[locale] === hash)) found.add(locale)
    }
  }
  const readUrl = inspectDataUrls()
  const checkUrls = (text: string) => {
    for (const written of writtenDataUrlsIn(text)) {
      if (!written.readings.some(isJsonBase64DataUrl)) continue
      for (const bytes of readUrl(written)) checkBytes(bytes)
    }
  }
  const checks = mapTextChecks(texts, common)
  const checkText = (source: string) => {
    // The map parser unwraps its JSON. A text in it can still be escaped.
    const forms = readings(source)
    const says = (text: string) => forms.some((form) => form.includes(text))
    if (says(TEST_SEO_SENTINEL)) {
      const marked = LOCALES.filter((locale) => says(`${TEST_SEO_SENTINEL}${locale}-`))
      for (const locale of marked.length > 0 ? marked : LOCALES) add(locale)
    }
    for (const { locale, sought } of checks) {
      if (sought.some(({ finds }) => forms.some(finds))) add(locale)
    }
  }
  const checkSource = (source: string, bytes?: Buffer) => {
    checkBytes(bytes ?? source)
    checkText(source)
  }
  const maps = inspectSourceMaps(checkSource, undefined, checkBytes, checkText)
  const checkFileUrls = (text: string) => {
    const inline = inlineMapsIn(text)
    maps.inline(inline)
    checkUrls(inline.residue)
  }
  const bundle = [...files]
  const privateMaps = new Set<string>()
  if (environment === "prerender") {
    for (const file of bundle) {
      if (file.type === "chunk" && file.map && file.sourcemapFileName) {
        privateMaps.add(file.sourcemapFileName)
      }
    }
  }
  for (const file of reads) add(seoFileOf(root, file))
  for (const file of bundle) {
    if (file.type === "asset") {
      for (const original of file.originalFileNames) add(SEO_PATHS.get(original))
      const { source } = file
      checkBytes(source)
      // Astro can move emitted assets out of prerender. Only its generated chunk maps stay private.
      if (privateMaps.has(file.fileName) && file.originalFileNames.length === 0) continue
      const externalMap = file.fileName.endsWith(".map")
      if (externalMap) maps.serialized(source)
      const text = typeof source === "string" ? source : Buffer.from(source).toString("utf8")
      if (externalMap) checkUrls(maps.withoutRepresentedMaps(text))
      else checkFileUrls(text)
    } else if (environment !== "prerender") {
      if (file.map != null) maps.map(file.map)
      if (environment === "worker") {
        for (const id of file.moduleIds ?? []) add(seoFileOf(root, id))
      }
      checkFileUrls(file.code)
    }
  }
  return LOCALES.filter((locale) => found.has(locale))
}

type AssetRefusal = readonly Locale[] | null | typeof DATA_URL_PROBLEM

/** Rebuilds only our diagnostics. Rolldown can nest them in a worker error or alongside other errors. */
export const closeSeoAssetFailure = (
  error: unknown,
  refusals: ReadonlyMap<string, AssetRefusal>
): unknown => {
  if (refusals.size === 0) return error
  const found = new Set<Locale>()
  let mapProblem = false
  let dataProblem = false
  const independent: string[] = []
  const seen = new Set<unknown>()
  const visit = (item: unknown): boolean => {
    if (seen.has(item)) return false
    seen.add(item)
    if (item === null || typeof item !== "object") {
      independent.push(String(item))
      return false
    }
    // Read the separate errors before their summary, which may contain both kinds of error.
    if ("errors" in item && Array.isArray(item.errors) && item.errors.length > 0) {
      return item.errors.map(visit).includes(true)
    }
    const message = "message" in item && typeof item.message === "string" ? item.message : ""
    const matches = [...refusals].filter(([marker]) => message.includes(marker))
    if (matches.length > 0) {
      for (const [, names] of matches) {
        if (names === null) mapProblem = true
        else if (names === DATA_URL_PROBLEM) dataProblem = true
        else for (const locale of names) found.add(locale)
      }
      return true
    }
    const before = independent.length
    if ("cause" in item && item.cause !== undefined && visit(item.cause)) return true
    independent.splice(before, 0, message || "Another build error")
    return false
  }
  visit(error)
  if (found.size === 0 && !mapProblem && !dataProblem) return error
  const messages = []
  if (found.size > 0) {
    messages.push(
      named(
        "SEO texts are only for the generation of the pages",
        LOCALES.filter((locale) => found.has(locale))
      )
    )
  }
  if (mapProblem) messages.push(SOURCE_MAP_PROBLEM)
  if (dataProblem) messages.push(DATA_URL_PROBLEM)
  return seoError([...messages, ...independent].join("\n"))
}

/** Vite gives what an alias resolver returns to Rolldown, which waits for it, but its type has no promise. */
const asAliasResolver = (resolver: AsyncAliasResolver): AliasResolver =>
  resolver as unknown as AliasResolver

/** Vite's prerender CSS resolver uses the environment's aliases, bypassing createResolver. */
export const guardedCssAliases = (
  aliases: readonly Alias[],
  readingCss: () => boolean,
  beforeRead: (id: string) => void
): Alias[] => [
  ...aliases.map((alias): Alias => {
    const custom = alias.customResolver
    const original = typeof custom === "function" ? custom : custom?.resolveId
    return {
      ...alias,
      customResolver: {
        ...(typeof custom === "object" && custom !== null ? custom : {}),
        resolveId: asAliasResolver(async function (id, importer, options) {
          const result = original
            ? await original.call(this, id, importer, options)
            : await this.resolve(id, importer, { skipSelf: true, ...options })
          if (readingCss()) {
            if (typeof result === "string") beforeRead(result)
            else beforeRead(result ? result.id : id)
          }
          if (original || result) return result
          // The default Vite alias resolver keeps the alias target when it cannot resolve further.
          if (!isAbsolute(id)) this.warn(`Alias target did not resolve to an absolute path: ${id}`)
          return { id }
        }),
      },
    }
  }),
  {
    // An identity replacement for requests that match none of the aliases above.
    find: /(?:)/,
    replacement: "",
    customResolver: asAliasResolver(async function (id, importer, options) {
      if (!readingCss()) return null
      const result = await this.resolve(id, importer, { skipSelf: true, ...options })
      beforeRead(result?.id ?? id)
      return result
    }),
  },
]

export const guardSeoAssets = (
  digests: readonly SeoDigests[],
  texts?: SiteSeo,
  common: readonly string[] = []
) => {
  // A worker does not call buildApp. Its guard shares these refusals with the application only.
  // The private marker survives Vite and Rolldown's wrappers without classifying unrelated errors.
  const refusals = new Map<string, AssetRefusal>()
  const cssRead = new AsyncLocalStorage<true>()
  const readingCss = () => cssRead.getStore() === true
  const refuse = (failure: AssetRefusal): never => {
    const marker = `portfolio-seo-asset-refusal: ${randomUUID()}`
    refusals.set(marker, failure)
    throw seoError(marker)
  }
  const refuseFile = (root: string, id: string) => {
    const locale = seoFileOf(root, id)
    if (locale) refuse([locale])
  }

  const forBundle = (worker: boolean): VitePlugin => {
    const reads = new WeakMap<object, Set<string>>()
    const wrapped = new WeakSet<object>()
    const configured = new WeakSet<object>()
    const guarded = new WeakSet<object>()
    const plugin: VitePlugin = {
      name: worker ? "portfolio-worker-seo-assets" : "portfolio-seo-assets",
      apply: "build",
      enforce: "post",
      sharedDuringBuild: !worker,
      load: {
        // Hook order puts this ahead of consumedSeo's load, even though the bundle guard runs late.
        order: "pre",
        handler(id) {
          const { name, config } = this.environment
          const locale = seoFileOf(config.root, id)
          if (!locale) return
          // Leave the private raw reads and their aggregate validation to consumedSeo.
          if (
            !worker &&
            name === "prerender" &&
            id === resolve(config.root, `seo/${locale}.json?raw`)
          ) {
            return
          }
          refuse([locale])
        },
      },
      configResolved(config) {
        const { plugins, root } = config
        if (!configured.has(config)) {
          configured.add(config)
          // Client and SSR (including the worker client) use this for Vite's lazy @import resolver.
          const createResolver = config.createResolver.bind(config)
          const guardedResolver: typeof createResolver = (options) => {
            const resolveId = createResolver(options)
            return async (...args) => {
              const id = await resolveId(...args)
              if (id && readingCss()) refuseFile(root, resolve(id))
              else if (id && worker) refuseFile(root, id)
              return id
            }
          }
          // The type of a resolved configuration is read-only, but not the object.
          Object.assign(config, { createResolver: guardedResolver })
        }
        for (const name of [
          "vite:asset-import-meta-url",
          "vite:css",
          "@tailwindcss/vite:generate:build",
        ]) {
          const hook = plugins.find((candidate) => candidate.name === name)?.transform
          const tailwind = name === "@tailwindcss/vite:generate:build"
          if (tailwind && !hook) continue
          if (!hook || typeof hook === "function") {
            throw seoError("The build cannot check SEO asset references")
          }
          if (wrapped.has(hook)) continue
          wrapped.add(hook)
          const transform = hook.handler
          hook.handler = function (...args) {
            const addWatchFile = (id: string) => {
              // Tailwind's onDependency reports a stylesheet before reading it, even for @import.
              if (tailwind) refuseFile(root, id)
              // Vite's URL hooks can report it after the read, including for forced ?inline.
              if (seoFileOf(root, id)) {
                const environment = this.environment
                const files = reads.get(environment) ?? new Set<string>()
                files.add(id)
                reads.set(environment, files)
              }
              this.addWatchFile(id)
            }
            const context = new Proxy(this, {
              get(target, key) {
                if (key === "addWatchFile") return addWatchFile
                const value: unknown = Reflect.get(target, key)
                return typeof value === "function" ? value.bind(target) : value
              },
            })
            const run = () => transform.call(context, ...args)
            return name === "vite:css" ? cssRead.run(true, run) : run()
          }
        }
      },
      buildStart() {
        const environment = this.environment
        if (environment.name !== "prerender" || guarded.has(environment)) return
        guarded.add(environment)
        const { config } = environment
        // The normal module resolver has already been created. The CSS resolver is lazy and
        // copies these aliases when Vite reaches its first imports in this environment.
        config.resolve = {
          ...config.resolve,
          alias: guardedCssAliases(config.resolve.alias, readingCss, (id) =>
            refuseFile(config.root, resolve(id))
          ),
        }
      },
      generateBundle: {
        order: "post",
        handler(_, bundle) {
          const environment = this.environment
          let wrong: Locale[]
          try {
            wrong = seoAssetsIn(
              environment.config.root,
              worker ? "worker" : environment.name,
              Object.values(bundle),
              digests,
              reads.get(environment),
              texts,
              common
            )
          } catch (error) {
            if (isSourceMapProblem(error)) refuse(null)
            if (isDataUrlProblem(error)) refuse(DATA_URL_PROBLEM)
            throw error
          }
          if (wrong.length > 0) refuse(wrong)
          // A refusal caught inside another plugin must still prevent the application from writing.
          if (!worker && refusals.size > 0) {
            const prior = [...refusals.values()]
            if (prior.includes(null)) refuse(null)
            if (prior.includes(DATA_URL_PROBLEM)) refuse(DATA_URL_PROBLEM)
            refuse(prior.flatMap((names) => (names === DATA_URL_PROBLEM ? [] : (names ?? []))))
          }
        },
      },
    }
    return plugin
  }

  const plugin = forBundle(false)
  plugin.buildApp = {
    order: "pre",
    async handler(builder) {
      refusals.clear()
      const build = builder.build.bind(builder)
      builder.build = async (environment) => {
        try {
          return await build(environment)
        } catch (error) {
          throw closeSeoAssetFailure(error, refusals)
        }
      }
    },
  }
  return { plugin, workerPlugins: () => [forBundle(true)] }
}
