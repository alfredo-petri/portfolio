// Shared packaging helpers for T26 tests: build the workspace packages and Node apps, stage a
// throwaway workspace, deploy production packages with pnpm and strip the runtime tree of
// TypeScript sources and links back to the checkout.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import { dirname, join, resolve, sep } from "node:path"

export const ROOT = resolve(import.meta.dirname, "..")

export const PNPM_ENV = {
  ...process.env,
  // Deploy applies --prod/--no-optional to the workspace state; never let a later pnpm command
  // react by reinstalling dependencies in the checkout.
  npm_config_verify_deps_before_run: "false",
  pnpm_config_verify_deps_before_run: "false",
}

export const run = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? PNPM_ENV,
    encoding: "utf8",
  })
  if (result.error) throw result.error
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`
  )
  return result
}

const runAsync = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) =>
  new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? PNPM_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.on("error", rejectPromise)
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise()
      } else {
        rejectPromise(
          new Error(`${command} ${args.join(" ")} failed (exit ${code}):\n${stdout}\n${stderr}`)
        )
      }
    })
  })

export const walk = (root: string): string[] => {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      const stats = lstatSync(path)
      if (stats.isSymbolicLink()) {
        files.push(path)
      } else if (stats.isDirectory()) {
        visit(path)
      } else {
        files.push(path)
      }
    }
  }
  visit(root)
  return files.sort()
}

export const buildRuntime = (
  packages: readonly string[] = [
    "@portfolio/api",
    "@portfolio/worker",
    "@portfolio/rum-gateway",
    "@portfolio/db",
  ]
) => {
  const filters = packages.flatMap((name) => ["--filter", `${name}...`])
  run("pnpm", ["-r", "--if-present", ...filters, "run", "build"])
}

export const RUNTIME_PACKAGES = [
  "apps/api",
  "apps/worker",
  "apps/rum-gateway",
  "packages/access",
  "packages/contact",
  "packages/db",
  "packages/operations",
  "packages/runtime-config",
  "packages/shared-kernel",
  "packages/telemetry",
  "packages/unix-socket",
]

const copyPackage = (source: string, target: string) => {
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) {
    if (name === "node_modules" || name === ".cache" || name === ".astro") continue
    cpSync(join(source, name), join(target, name), { recursive: true })
  }
}

// A temporary workspace with the built package contents and manifests: pnpm deploy runs without
// touching the checkout node_modules or workspace state, just like a disposable build stage.
export const stageWorkspace = (
  target: string,
  packagePaths: readonly string[] = RUNTIME_PACKAGES
) => {
  mkdirSync(target, { recursive: true })
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    cpSync(join(ROOT, file), join(target, file))
  }
  for (const packagePath of packagePaths) {
    copyPackage(join(ROOT, packagePath), join(target, packagePath))
  }
  return target
}

// Runtime staging removes every TypeScript source and declaration (including third-party files
// shipped by zod or better-auth), dangling links and the package self-link back to the staged
// workspace. Nothing outside the deployed directory may be needed at runtime.
const pruneTypePackages = (directory: string) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    const path = join(directory, entry.name)
    if (
      entry.name === "@types" ||
      (entry.name.startsWith("@types+") && directory.endsWith(".pnpm"))
    ) {
      rmSync(path, { recursive: true, force: true })
      continue
    }
    pruneTypePackages(path)
  }
}

export const pruneRuntime = (target: string) => {
  const root = realpathSync(target)
  pruneTypePackages(target)
  for (const path of walk(target)) {
    const stats = lstatSync(path)
    if (stats.isFile() && /\.(?:[cm]?ts)$/.test(path)) unlinkSync(path)
  }
  for (const path of walk(target)) {
    const stats = lstatSync(path)
    if (!stats.isSymbolicLink()) continue
    let resolved: string | undefined
    try {
      resolved = realpathSync(path)
    } catch {
      // A dangling symlink cannot be used at runtime.
    }
    if (!resolved || (resolved !== root && !resolved.startsWith(`${root}${sep}`))) unlinkSync(path)
  }
}

const deployAsync = async (workspace: string, name: string, target: string) => {
  mkdirSync(dirname(target), { recursive: true })
  rmSync(target, { recursive: true, force: true })
  await runAsync(
    "pnpm",
    ["--ignore-scripts", "--filter", name, "deploy", "--prod", "--legacy", "--no-optional", target],
    { cwd: workspace }
  )
  pruneRuntime(target)
  return target
}

export const deployIntoTemporaryWorkspace = async (
  sandbox: string,
  packages: readonly [name: string, target: string][],
  workspacePackages: readonly string[] = RUNTIME_PACKAGES
): Promise<typeof packages> => {
  // pnpm shares a SQLite store index, so concurrent deploys race with "readonly database".
  const workspace = stageWorkspace(join(sandbox, "staged-workspace"), workspacePackages)
  try {
    for (const [name, target] of packages) await deployAsync(workspace, name, target)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
  return packages
}
