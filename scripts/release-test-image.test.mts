import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { withIsolatedImage } from "../apps/web/e2e-content/isolated-image.ts"
import { prepare } from "./release-test-image.mts"

const GIVEN = {
  PORTFOLIO_E2E_MODE: "isolated",
  PORTFOLIO_E2E_NGINX_PORT: "45123",
  PORTFOLIO_E2E_BASE_URL: "https://127.0.0.1:45123",
}

// What Playwright does with the fixture of an option: the context and the page come only after it
// gives the address. Here they are a list, and nothing is opened.
const openWith = async (env: Readonly<Record<string, string | undefined>>) => {
  const opened: string[] = []
  const error = await withIsolatedImage(env)({}, (address) => {
    opened.push(address)
    return Promise.resolve()
  }).then(
    () => undefined,
    (reason: unknown) => reason
  )
  return { opened, error }
}

describe("address of the image with test content (CA-40)", () => {
  it("is the one of the harness, with any port that a server can have", async () => {
    for (const port of ["1", "443", "8443", "45123", "65535"]) {
      const address = `https://127.0.0.1:${port}`
      const { opened, error } = await openWith({
        ...GIVEN,
        PORTFOLIO_E2E_NGINX_PORT: port,
        PORTFOLIO_E2E_BASE_URL: address,
      })
      assert.equal(error, undefined, port)
      assert.deepEqual(opened, [address])
    }
  })

  it("opens nothing without the whole context, or with any other", async () => {
    const at = (address: string) => ({ PORTFOLIO_E2E_BASE_URL: address })
    const onPort = (port: string) => ({
      PORTFOLIO_E2E_NGINX_PORT: port,
      PORTFOLIO_E2E_BASE_URL: `https://127.0.0.1:${port}`,
    })
    const cases: Record<string, Readonly<Record<string, string | undefined>>> = {
      ...Object.fromEntries(
        Object.keys(GIVEN).flatMap((name) => [
          [`no ${name}`, { [name]: undefined }],
          [`empty ${name}`, { [name]: "" }],
        ])
      ),
      "the mode of the release": { PORTFOLIO_E2E_MODE: "production" },
      "another mode": { PORTFOLIO_E2E_MODE: "preview" },
      "a mode with a space": { PORTFOLIO_E2E_MODE: "isolated " },
      "another port": at("https://127.0.0.1:8443"),
      "no port": at("https://127.0.0.1"),
      "no encryption": at("http://127.0.0.1:45123"),
      "a name of this machine": at("https://localhost:45123"),
      "another address of this machine": at("https://127.0.0.2:45123"),
      "the short form of the address": at("https://127.1:45123"),
      "a host that starts alike": at("https://127.0.0.1.example.com:45123"),
      "another host": at("https://example.com:45123"),
      credentials: at("https://user:secret@127.0.0.1:45123"),
      "a host as credentials": at("https://127.0.0.1:45123@example.com"),
      "a final slash": at("https://127.0.0.1:45123/"),
      "a path": at("https://127.0.0.1:45123/admin"),
      "a query": at("https://127.0.0.1:45123?a=1"),
      "a fragment": at("https://127.0.0.1:45123#a"),
      "a space": at(" https://127.0.0.1:45123"),
      "a line break": at("https://127.0.0.1:45123\n"),
      "port 0": onPort("0"),
      "a port with a zero before": onPort("08443"),
      "a port above the last": onPort("65536"),
      "a negative port": onPort("-1"),
      "a port that is not a number": onPort("https"),
      "a port with a path": onPort("45123/admin"),
      "a port with a line break": onPort("45123\n"),
    }
    assert.deepEqual((await openWith({})).opened, [])
    for (const [name, change] of Object.entries(cases)) {
      const { opened, error } = await openWith({ ...GIVEN, ...change })
      assert.deepEqual(opened, [], name)
      assert.ok(error instanceof Error, name)
      assert.match(error.message, /pnpm test:test-image/, name)
      // What was given may have a password.
      assert.doesNotMatch(error.message, /secret|example\.com|45123/, name)
    }
  })
})

describe("preparation of the image with test content (CA-40)", () => {
  const ALL = { transfer: "/transfer", sha256: "sha256:a", attempt: "1", state: "/state.json" }
  const prepareWith = async (args: Partial<Record<keyof typeof ALL, string>>) => {
    const done: string[] = []
    const does =
      <T,>(name: string, value: T) =>
      () => {
        done.push(name)
        return value
      }
    const given = new Map(Object.entries(args).filter(([, value]) => value !== undefined))
    const error = await prepare(given, {
      producer: does("producer", {} as never),
      receive: does(
        "receive",
        Promise.resolve({ state: { images: {} }, descriptorText: "{}", realSha256: "b" } as never)
      ),
      build: does("build", "sha256:c"),
      write: does("write", undefined),
    }).then(
      () => undefined,
      (reason: unknown) => reason
    )
    return { done, error }
  }

  it("loads and builds nothing before every option is there", async () => {
    for (const name of ["state", "transfer", "sha256", "attempt"] as const) {
      for (const value of [undefined, ""]) {
        const { done, error } = await prepareWith({ ...ALL, [name]: value })
        assert.deepEqual(done, [], `${name} ${JSON.stringify(value)}`)
        assert.ok(error instanceof Error)
        assert.equal(error.message, `--${name} is required`)
      }
    }
  })

  it("receives, builds and only then writes, with all of them", async () => {
    const { done, error } = await prepareWith(ALL)
    assert.equal(error, undefined)
    assert.deepEqual(done, ["producer", "receive", "build", "write"])
  })
})
