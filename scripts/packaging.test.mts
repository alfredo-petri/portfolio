import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { after, before, describe, it } from "node:test"

const ROOT = resolve(import.meta.dirname, "..")
const PNPM_ENV = {
  ...process.env,
  // Deploy applies --prod/--no-optional to the workspace state; never let a later pnpm command
  // react by reinstalling dependencies in the checkout.
  npm_config_verify_deps_before_run: "false",
  pnpm_config_verify_deps_before_run: "false",
}

const run = (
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

const buildRuntime = () => {
  run("pnpm", [
    "-r",
    "--if-present",
    "--filter",
    "./packages/*",
    "--filter",
    "@portfolio/api",
    "--filter",
    "@portfolio/worker",
    "--filter",
    "@portfolio/rum-gateway",
    "run",
    "build",
  ])
}

const deploy = (name: string, target: string) => {
  run("pnpm", ["--filter", name, "deploy", "--prod", "--legacy", "--no-optional", target])
}

const ORG_ID = "0190d5a0-0000-7000-8000-00000000e001"
const COMMIT = "a".repeat(40)

const productionEnv = (databaseUrl: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  NODE_DISABLE_COMPILE_CACHE: "1",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION: "0.4.2",
  SERVICE_COMMIT_SHA: COMMIT,
  DATABASE_URL: databaseUrl,
  PORTFOLIO_ORGANIZATION_ID: ORG_ID,
  API_SOCKET_PATH: "/run/portfolio/api/a.sock",
  PUBLIC_ORIGIN: "https://alfredopetri.dev.br",
  BETTER_AUTH_URL: "https://alfredopetri.dev.br",
  WEB_ORIGINS: "https://alfredopetri.dev.br",
  OPERATION_HASH_SECRET: "operation-hash-secret-with-at-least-32-chars",
  BETTER_AUTH_SECRET: "better-auth-secret-with-at-least-32-characters",
  CONTACT_RATE_LIMIT_SECRET: "contact-rate-secret-with-at-least-32-characters",
  GITHUB_CLIENT_ID: "github-client-id",
  GITHUB_CLIENT_SECRET: "github-client-secret",
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
})

describe("packaged runtime (T26)", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "portfolio-packaging-"))

  before(() => {
    buildRuntime()
  })

  after(() => {
    rmSync(sandbox, { recursive: true, force: true })
    // A deploy with --prod/--no-optional records those settings in the checkout workspace state.
    run("pnpm", ["install", "--frozen-lockfile"], { env: { ...PNPM_ENV, CI: "true" } })
  })

  it("loads the API production configuration from a package deployed outside the checkout", () => {
    const api = join(sandbox, "apps/api")
    deploy("@portfolio/api", api)
    assert.equal(existsSync(join(api, "dist/server.js")), true, "API dist/server.js is missing")

    // The fallback reader points three levels above dist/config.js; it must not be consulted.
    writeFileSync(join(sandbox, "package.json"), "{ this is not valid JSON")

    const probe = [
      `const { loadApiConfig } = await import(${JSON.stringify(pathToFileURL(join(api, "dist/config.js")).href)})`,
      "const config = loadApiConfig(process.env)",
      "process.stdout.write(config.serviceVersion)",
    ].join("\n")
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: api,
      env: productionEnv("postgres://api:api-password@127.0.0.1:1/portfolio"),
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "0.4.2")
  })
})
