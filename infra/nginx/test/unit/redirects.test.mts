const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import { EXPECTED_CHAINS } from "../../../../apps/web/src/i18n/legacy-redirect-chains.ts"
import {
  REDIRECT_RULES,
  type RedirectRule,
} from "../../../../apps/web/src/i18n/legacy-redirects.ts"
import { renderRedirects, sourceToRegex } from "../../generate-redirects.mts"

const checkedIn = readFileSync(new URL("../../snippets/redirects.conf", import.meta.url), "utf8")

const entries = (output: string, variable: string): Array<[string, string]> => {
  const map = new RegExp(`map \\$request_uri \\$${variable} \\{\\n([\\s\\S]*?)\\n\\}`).exec(output)
  assert.ok(map, `missing map ${variable}`)
  return at(map, 1)
    .split("\n")
    .map((line) => /^\s+"(~[^"]+)"\s+"?([^";]*)"?;\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => [at(match, 1), at(match, 2)] as const)
}

/** Applies the generated maps like Nginx does: the first matching regex wins. */
const evaluate = (output: string, path: string): readonly [string, string] | undefined => {
  const locations = entries(output, "portfolio_redirect_location")
  const statuses = entries(output, "portfolio_redirect_status")
  for (const [index, [pattern, location]] of locations.entries()) {
    const match = new RegExp(pattern.slice(1)).exec(path)
    if (!match) continue
    assert.equal(at(statuses, index)[0], pattern)
    return [
      at(statuses, index)[1],
      location
        .replace("$portfolio_path", () => match.groups?.portfolio_path ?? "")
        .replace("$portfolio_query", () => match.groups?.portfolio_query ?? ""),
    ]
  }
  return undefined
}

describe("Nginx redirect generator (legacy-redirects.ts source of truth)", () => {
  it("keeps the checked-in snippet identical to the generated output", () => {
    assert.equal(checkedIn, renderRedirects())
  })

  it("answers every declared chain with the Vercel hops", () => {
    for (const [path, hops] of EXPECTED_CHAINS) {
      let current = path
      for (const { status, location } of hops) {
        assert.deepEqual(evaluate(checkedIn, current), [String(status), location], path)
        current = location
      }
      assert.equal(evaluate(checkedIn, current), undefined, path)
    }
  })

  it("only builds locations of the same origin and refuses the rest", () => {
    for (const [path, expected] of [
      ["//evil.example/", ["308", "/evil.example/"]],
      ["/en//evil.example/login", ["308", "/en/evil.example/login"]],
      ["/pt-BR//x/", ["308", "/pt-BR/x/"]],
      ["/en/\\evil.example", ["400", ""]],
      ["/pt-BR/a\\b", ["400", ""]],
      ["//\\evil.example/", ["400", ""]],
      ["/x/?u=//evil.example/\\", ["308", "/x?u=//evil.example/\\"]],
    ] as const) {
      assert.deepEqual(evaluate(checkedIn, path), expected, path)
    }
    for (const destination of ["//evil.example/:path+", "/:path+", "https://evil.example/:path+"]) {
      const translate = () => sourceToRegex("/old/:path+", destination)
      if (destination === "/:path+") assert.doesNotThrow(translate)
      else assert.throws(translate, /same origin/)
    }
    assert.throws(() => sourceToRegex("/old", "/\\evil.example"), /same origin/)
  })

  it("derives the patterns and statuses from the supplied rules", () => {
    const rules: readonly RedirectRule[] = [
      { source: "/old/:path+/", destination: "/new/:path+", kind: "legacy" },
      { source: "/v1.0/(x)", destination: "/v1/(x)", kind: "legacy" },
      { source: "/trail/", destination: "/trail", kind: "legacy" },
    ]
    const generated = renderRedirects(rules, false)
    assert.deepEqual(evaluate(generated, "/old/a/b/"), ["307", "/new/a/b"])
    assert.deepEqual(evaluate(generated, "/v1.0/(x)"), ["307", "/v1/(x)"])
    assert.deepEqual(evaluate(generated, "/trail/?a=1"), ["307", "/trail?a=1"])
    assert.equal(evaluate(generated, "/v1x0/(x)"), undefined)
  })

  it("turns a permanent legacy setting into 308, like toVercelRedirects", () => {
    const generated = renderRedirects(REDIRECT_RULES, true)
    for (const [path, hops] of EXPECTED_CHAINS) {
      if (hops.length > 0) assert.equal(evaluate(generated, path)?.[0], "308", path)
    }
    assert.ok(
      entries(generated, "portfolio_redirect_status").every(([, status]) => status !== "307")
    )
  })

  it("escapes regex metacharacters in literal sources and destinations", () => {
    const { pattern, location } = sourceToRegex("/a.b+c/(d)", "/next/$1")
    assert.equal(pattern, "^/a\\.b\\+c/\\(d\\)(?<portfolio_query>\\?.*)?$")
    assert.equal(location, "/next/$1$portfolio_query")
    assert.ok(new RegExp(pattern).test("/a.b+c/(d)"))
    assert.equal(new RegExp(pattern).test("/axb+c/(d)"), false)
  })

  it("rejects wildcard forms it cannot translate instead of emitting a weaker rule", () => {
    assert.throws(() => sourceToRegex("/:path*/x", "/:path*"), /wildcard/)
    assert.throws(() => sourceToRegex("/a/:one/:two+", "/b/:one/:two+"), /wildcard/)
    assert.throws(() => sourceToRegex("/a/**", "/"), /wildcard/)
  })
})
