import { lstatSync, readdirSync } from "node:fs"
import { dirname, join, parse, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

import type { AstroConfig, AstroIntegration, ViteUserConfig } from "astro"

import { closedError } from "../content/closed-error.ts"

type Surface = "public" | "output"
type BuildApp = NonNullable<NonNullable<ViteUserConfig["builder"]>["buildApp"]>
type ViteConfig = Parameters<BuildApp>[0]["config"]

const unsafe = (surface: Surface) =>
  closedError(
    surface === "public"
      ? "Unsafe filesystem entry in the build public directory"
      : "Unsafe filesystem entry in the build output"
  )

const absolute = (path: URL | string) =>
  resolve(typeof path === "string" ? path : fileURLToPath(path))

const status = (surface: Surface, path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch {
    throw unsafe(surface)
  }
}

/** Only inspect metadata of ancestors: never enumerate a sibling of an effective root. */
const directoryExists = (surface: Surface, path: string, optional: boolean): boolean => {
  const { root } = parse(path)
  let current = root
  for (const component of path.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component)
    const entry = status(surface, current)
    if (!entry && optional) return false
    if (!entry?.isDirectory()) throw unsafe(surface)
  }
  return true
}

export function* regularBuildFiles(
  dir: URL | string,
  surface: Surface,
  optional = false
): Generator<string> {
  const path = absolute(dir)
  if (path === parse(path).root) throw unsafe(surface)
  if (!directoryExists(surface, path, optional)) return

  const directories = [path]
  for (let directory = directories.pop(); directory !== undefined; directory = directories.pop()) {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      throw unsafe(surface)
    }
    for (const name of names) {
      const child = join(directory, name)
      const entry = status(surface, child)
      if (entry?.isDirectory()) directories.push(child)
      else if (!entry?.isFile() || entry.nlink !== 1) throw unsafe(surface)
      else yield child
    }
  }
}

export const assertBuildTree = (dir: URL | string, surface: Surface, optional = false): void => {
  const files = regularBuildFiles(dir, surface, optional)
  while (!files.next().done) {
    // Consume the traversal without retaining the filenames.
  }
}

/** A write may create a file, or replace the contents of an existing single-link file. */
export const assertOutputFile = (file: URL | string, optional = false): void => {
  const path = absolute(file)
  directoryExists("output", dirname(path), false)
  const entry = status("output", path)
  if (!entry && optional) return
  if (!entry?.isFile() || entry.nlink !== 1) throw unsafe("output")
}

/** Leave independent application errors intact; filesystem errors can contain free paths. */
export const withOutputAccess = <T>(operation: () => T): T => {
  try {
    return operation()
  } catch (error) {
    if (error instanceof Error && "syscall" in error) throw unsafe("output")
    throw error
  }
}

export const viteTraversal = () => {
  const checkPublic = ({ publicDir }: Pick<ViteConfig, "command" | "publicDir">) => {
    if (publicDir) assertBuildTree(publicDir, "public", true)
  }
  let workerRefused = false
  const application = {
    name: "portfolio-build-traversal",
    configResolved: checkPublic,
    buildApp: {
      order: "pre",
      async handler(builder: Parameters<BuildApp>[0]) {
        workerRefused = false
        const build = builder.build.bind(builder)
        builder.build = async (environment) => {
          const { root, build: options } = environment.config
          const { outDir, rolldownOptions } = options
          const roots = new Set([resolve(root, outDir)])
          if (options.write !== false) {
            const outputs = Array.isArray(rolldownOptions.output)
              ? rolldownOptions.output
              : [rolldownOptions.output]
            for (const output of outputs) {
              if (!output?.dir) continue
              roots.add(resolve(rolldownOptions.cwd ?? process.cwd(), output.dir))
              if (options.copyPublicDir || options.emptyOutDir !== false) {
                roots.add(resolve(root, output.dir))
              }
            }
          }
          const checkOutput = () => {
            for (const dir of roots) assertBuildTree(dir, "output", true)
          }
          checkPublic(environment.config)
          checkOutput()
          try {
            const result = await build(environment)
            checkPublic(environment.config)
            checkOutput()
            return result
          } catch (error) {
            // Rolldown can decorate the worker error with the importer path and code frame.
            if (workerRefused) throw unsafe("public")
            throw error
          }
        }
      },
    },
    generateBundle() {
      if (workerRefused) throw unsafe("public")
    },
  } satisfies ViteConfig["plugins"][number]
  const worker = () =>
    ({
      name: "portfolio-worker-public-traversal",
      configResolved(config: Parameters<typeof checkPublic>[0]) {
        if (config.command !== "build") return
        try {
          checkPublic(config)
        } catch (error) {
          workerRefused = true
          throw error
        }
      },
    }) satisfies ViteConfig["plugins"][number]
  return { application, worker }
}

export const buildTraversal = (
  nodeAdapter: boolean,
  vitePlugin: ViteConfig["plugins"][number]
): AstroIntegration => {
  let config: AstroConfig
  const checkOutput = (dir: URL, optional: boolean) => {
    if (absolute(dir) !== absolute(config.outDir)) assertBuildTree(config.outDir, "output", true)
    assertBuildTree(dir, "output", optional)
    if (nodeAdapter) assertBuildTree(config.build.server, "output", optional)
  }
  return {
    name: "portfolio-output-traversal",
    hooks: {
      "astro:config:setup": ({ command, updateConfig }) => {
        // The build's content sync uses Vite in serve mode. Register for the Astro command.
        if (command === "build") updateConfig({ vite: { plugins: [vitePlugin] } })
      },
      "astro:config:done": ({ config: resolved }) => {
        config = resolved
      },
      "astro:build:start": () => {
        // Astro empties this directory before it creates the Vite builder.
        assertBuildTree(config.outDir, "output", true)
      },
      "astro:build:generated": ({ dir }) => checkOutput(dir, true),
      "astro:build:done": ({ dir }) => checkOutput(dir, false),
    },
  }
}
