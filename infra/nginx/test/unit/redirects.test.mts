const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import {
  LEGACY_REDIRECT_PERMANENT,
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
    .map((line) => /^\s+"(~[^"]+)"\s+"?([^";]+)"?;\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => [at(match, 1), at(match, 2)] as const)
}

describe("Nginx redirect generator (legacy-redirects.ts source of truth)", () => {
  it("keeps the checked-in snippet identical to the generated output", () => {
    assert.equal(checkedIn, renderRedirects())
  })

  it("emits one ordered rule per source rule, with the current 307/308 statuses", () => {
    const statuses = entries(checkedIn, "portfolio_redirect_status")
    const locations = entries(checkedIn, "portfolio_redirect_location")
    assert.equal(statuses.length, REDIRECT_RULES.length)
    assert.equal(locations.length, REDIRECT_RULES.length)

    for (const [index, rule] of REDIRECT_RULES.entries()) {
      const [pattern, status] = at(statuses, index)
      const [samePattern, location] = at(locations, index)
      assert.equal(pattern, samePattern)
      assert.equal(
        status,
        rule.kind === "canonical" ? "308" : LEGACY_REDIRECT_PERMANENT ? "308" : "307"
      )
      const regex = new RegExp(pattern.slice(1))
      if (!rule.source.includes(":")) {
        assert.ok(regex.test(rule.source), `${rule.source} should match ${pattern}`)
      }
      assert.match(location, /^(\/|\.\.)/)
    }

    assert.equal(at(statuses, -1)[1], "308")
    assert.ok(statuses.slice(0, -1).every(([, status]) => status === "307"))
  })

  it("derives the patterns and statuses from the supplied rules", () => {
    const rules: readonly RedirectRule[] = [
      { source: "/old/:path+/", destination: "/new/:path+", kind: "legacy" },
      { source: "/v1.0/(x)", destination: "/v1/(x)", kind: "legacy" },
      { source: "/trail/", destination: "/trail", kind: "legacy" },
    ]
    const generated = renderRedirects(rules, false)
    const locations = entries(generated, "portfolio_redirect_location")
    const statuses = entries(generated, "portfolio_redirect_status")
    assert.equal(locations.length, 3)
    assert.deepEqual(
      statuses.map(([, status]) => status),
      ["307", "307", "307"]
    )

    const [wildcard, regex, literal] = locations.map(([pattern, location]) => {
      const match = new RegExp(pattern.slice(1)).exec("/old/a/b/")
      const capture = match?.groups?.portfolio_path
      return [
        match !== null,
        location.replace("$portfolio_path", capture ?? "").replace("$portfolio_query", ""),
        new RegExp(pattern.slice(1)).test("/v1.0/(x)"),
      ] as const
    })
    assert.deepEqual(wildcard, [true, "/new/a/b", false])
    assert.deepEqual(regex, [false, "/v1/(x)", true])
    assert.deepEqual(literal, [false, "/trail", false])
    assert.equal(
      new RegExp(at(entries(generated, "portfolio_redirect_location"), 2)[0].slice(1)).test(
        "/trail/"
      ),
      true
    )
  })

  it("turns a permanent legacy setting into 308, like toVercelRedirects", () => {
    const generated = renderRedirects(REDIRECT_RULES, true)
    assert.ok(
      entries(generated, "portfolio_redirect_status").every(([, status]) => status === "308")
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
