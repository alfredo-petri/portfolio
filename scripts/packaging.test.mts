import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

import { after, before, describe, it } from "node:test"

import { buildRuntime, deployIntoTemporaryWorkspace, walk } from "./packaging-runtime.mts"

const ORG_ID = "0190d5a0-0000-7000-8000-00000000e001"
const COMMIT = "a".repeat(40)
const WORKER_PORT = 9464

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

const workerProductionEnv = (databaseUrl: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  NODE_DISABLE_COMPILE_CACHE: "1",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION: "0.4.2",
  SERVICE_COMMIT_SHA: COMMIT,
  DATABASE_URL: databaseUrl,
  WORKER_HEALTH_PORT: String(WORKER_PORT),
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
})

const gatewayProductionEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  NODE_DISABLE_COMPILE_CACHE: "1",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION: "0.4.2",
  SERVICE_COMMIT_SHA: COMMIT,
  WEB_ORIGINS: "https://alfredopetri.dev.br",
  RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/a.sock",
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
})

const developmentEnv = (databaseUrl: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  NODE_DISABLE_COMPILE_CACHE: "1",
  DATABASE_URL: databaseUrl,
  PORTFOLIO_ORGANIZATION_ID: ORG_ID,
  BETTER_AUTH_URL: "http://127.0.0.1:4000",
  WEB_ORIGINS: "http://127.0.0.1:4321",
  OPERATION_HASH_SECRET: "operation-hash-secret-with-at-least-32-chars",
  BETTER_AUTH_SECRET: "better-auth-secret-with-at-least-32-characters",
})

const probeModule = (
  cwd: string,
  file: string,
  env: NodeJS.ProcessEnv,
  body: string
): ReturnType<typeof spawnSync> =>
  spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      body.replace("FILE", JSON.stringify(pathToFileURL(join(cwd, file)).href)),
    ],
    { cwd, env, encoding: "utf8" }
  )

describe("packaged runtime (T26)", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "portfolio-packaging-"))
  const api = join(sandbox, "apps/api")
  const worker = join(sandbox, "apps/worker")
  const gateway = join(sandbox, "apps/rum-gateway")
  const db = join(sandbox, "packages/db")

  before(async () => {
    buildRuntime()
    await deployIntoTemporaryWorkspace(sandbox, [
      ["@portfolio/api", api],
      ["@portfolio/worker", worker],
      ["@portfolio/rum-gateway", gateway],
      ["@portfolio/db", db],
    ])
  })

  after(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it("loads the API, worker and gateway production configuration from packages deployed outside the checkout", () => {
    assert.equal(existsSync(join(api, "dist/server.js")), true, "API dist/server.js is missing")
    assert.equal(existsSync(join(worker, "dist/main.js")), true, "worker dist/main.js is missing")
    assert.equal(existsSync(join(gateway, "dist/main.js")), true, "gateway dist/main.js is missing")

    // The fallback reader points three levels above dist/config.js; it must not be consulted.
    writeFileSync(join(sandbox, "package.json"), "{ this is not valid JSON")

    for (const [cwd, file, load, env, expected] of [
      [
        api,
        "dist/config.js",
        "loadApiConfig",
        productionEnv("postgres://api:api-password@127.0.0.1:1/portfolio"),
        "0.4.2",
      ],
      [
        worker,
        "dist/config.js",
        "loadWorkerConfig",
        workerProductionEnv("postgres://worker:worker-password@127.0.0.1:1/portfolio"),
        "0.4.2",
      ],
      [gateway, "dist/config.js", "loadGatewayConfig", gatewayProductionEnv(), "0.4.2"],
    ] as const) {
      const result = probeModule(
        cwd,
        file,
        env,
        `const { ${load} } = await import(FILE)\nconst config = ${load}(process.env)\nprocess.stdout.write(config.serviceVersion)`
      )
      assert.equal(result.status, 0, String(result.stderr))
      assert.equal(result.stdout, expected)
    }
  })

  it("refuses a release configuration without SERVICE_VERSION when package.json is unavailable", () => {
    rmSync(join(sandbox, "package.json"), { force: true })
    const result = probeModule(
      api,
      "dist/config.js",
      developmentEnv("postgres://api:api-password@127.0.0.1:1/portfolio"),
      `const { loadApiConfig } = await import(FILE)\ntry {\n  loadApiConfig(process.env)\n  process.stdout.write("loaded")\n} catch (error) {\n  process.stderr.write(error instanceof Error ? error.message : String(error))\n  process.exitCode = 1\n}`
    )
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, "")
    assert.match(String(result.stderr), /SERVICE_VERSION/)
    assert.doesNotMatch(String(result.stderr), /ENOENT|at /)
  })

  it("deploys only compiled JavaScript, runtime files, migrations and runtime dependencies", () => {
    for (const directory of [api, worker, gateway, db]) {
      const files = walk(directory)
      for (const path of files) {
        const relativePath = relative(directory, path)
        if (
          directory === api &&
          relativePath.startsWith(`dist${sep}`) &&
          !relativePath.split(sep).includes("node_modules")
        ) {
          assert.equal(
            relativePath.endsWith(".fixture.js"),
            false,
            `${relativePath} is a test fixture`
          )
        }
        const stats = lstatSync(path)
        if (stats.isSymbolicLink()) {
          const target = realpathSync(path)
          assert.equal(
            target.startsWith(realpathSync(directory)),
            true,
            `${relativePath} points outside the package: ${target}`
          )
          continue
        }
        if (!stats.isFile()) continue
        assert.doesNotMatch(relativePath, /^src\//, `${relativePath} should not ship source files`)
        assert.doesNotMatch(
          relativePath,
          /\.ts$/,
          `${relativePath} is an executable TypeScript file`
        )
        if (relativePath.startsWith("node_modules/") && relativePath.endsWith("package.json")) {
          const manifest = JSON.parse(readFileSync(path, "utf8")) as { name?: string }
          const name = manifest.name ?? ""
          assert.equal(
            /^(typescript|vitest|drizzle-kit|@vitest\/|@types\/)/.test(name),
            false,
            `${relativePath} installs dev dependency ${name}`
          )
        }
      }
      for (const required of [
        "package.json",
        ...(directory === db
          ? [
              "dist/cli/migrate.js",
              "dist/cli/bootstrap-owner.js",
              "migrations/meta/_journal.json",
              "sql/roles.sql",
              "sql/grants.sql",
            ]
          : [directory === api ? "dist/server.js" : "dist/main.js"]),
      ]) {
        assert.equal(
          existsSync(join(directory, required)),
          true,
          `${relative(directory, join(directory, required))} is missing`
        )
      }
    }

    assert.equal(existsSync(join(db, "dist/testing")), false, "test helpers must not ship")
    assert.equal(
      existsSync(join(db, "dist/migration-check.js")),
      false,
      "dev-only checker must not ship"
    )

    const workspacePackages = walk(join(api, "node_modules"))
      .filter((path) => path.endsWith("package.json"))
      .map((path) => ({
        path,
        manifest: JSON.parse(readFileSync(path, "utf8")) as {
          name?: string
          exports?: Record<string, unknown>
        },
      }))
      .filter(({ manifest }) => manifest.name?.startsWith("@portfolio/"))
    for (const { path, manifest } of workspacePackages) {
      const directory = resolve(path, "..")
      assert.equal(existsSync(join(directory, "src")), false, `${manifest.name} ships src`)
      const entry = (
        manifest.exports as Record<string, Record<string, string> | string> | undefined
      )?.["."]
      const target = typeof entry === "string" ? entry : entry?.default
      assert.match(target ?? "", /^\.\/dist\/.*\.js$/)
      assert.equal(
        existsSync(join(directory, target ?? "")),
        true,
        `${manifest.name} missing ${target}`
      )
    }
    assert.equal(workspacePackages.length > 0, true)
  })

  it("runs the packaged database CLIs with Node alone and refuses missing configuration", () => {
    const env = { PATH: process.env.PATH ?? "", NODE_DISABLE_COMPILE_CACHE: "1" }
    const runCli = (entry: string, environment: NodeJS.ProcessEnv = env, args: string[] = []) =>
      spawnSync(process.execPath, [join(db, entry), ...args], {
        cwd: db,
        env: environment,
        encoding: "utf8",
        timeout: 10_000,
      })

    const migrateMissing = runCli("dist/cli/migrate.js")
    assert.equal(migrateMissing.status, 1)
    assert.equal(migrateMissing.stdout, "")
    assert.equal(migrateMissing.stderr, "DATABASE_URL is required to run migrations.\n")

    const migrateUnreachable = runCli("dist/cli/migrate.js", {
      ...env,
      DATABASE_URL: "postgres://user:password@127.0.0.1:1/portfolio",
    })
    assert.equal(migrateUnreachable.status, 1)
    assert.equal(migrateUnreachable.stdout, "")
    assert.equal(
      migrateUnreachable.stderr,
      "migrate failed: could not connect to the database (ECONNREFUSED)\n"
    )

    const bootstrap = runCli("dist/cli/bootstrap-owner.js")
    assert.equal(bootstrap.status, 1)
    assert.match(String(bootstrap.stderr), /^Usage: DATABASE_URL=/)

    const revoke = runCli("dist/cli/revoke-grant.js")
    assert.equal(revoke.status, 1)
    assert.match(String(revoke.stderr), /^Usage: DATABASE_URL=/)

    const provision = runCli("dist/cli/provision-roles.js")
    assert.equal(provision.status, 1)
    assert.match(String(provision.stderr), /^provision-roles: DATABASE_ADMIN_URL/)
    assert.doesNotMatch(
      [migrateMissing, migrateUnreachable, bootstrap, revoke, provision]
        .map((result) => String(result.stderr))
        .join("\n"),
      /ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|Cannot find (module|package)|at /
    )
  })
})
