import { describe, expect, it } from "vitest"

import {
  MAX_SPANS,
  validateRumPayload,
  type OtlpPayload,
  type RumValidationOptions,
} from "./contract.ts"

const VERSION = "1.2.3"
const COMMIT = "a".repeat(40)
const INSTANCE = "b".repeat(32)
const TRACE = "c".repeat(32)
const SPAN_ID = "d".repeat(16)
const FINGERPRINT = "e".repeat(64)
const NOW_MS = 1_700_000_000_000
const OPTIONS: RumValidationOptions = {
  deploymentEnvironment: "production",
  acceptedVersionPairs: [{ serviceVersion: VERSION, vcsRevision: COMMIT }],
  nowMs: NOW_MS,
}

const pair = (key: string, value: Record<string, unknown>) => ({
  key,
  value,
})
const string = (key: string, value: string) => pair(key, { stringValue: value })
const double = (key: string, value: number) => pair(key, { doubleValue: value })

const resourceAttributes = (extra: unknown[] = []) => [
  string("service.name", "portfolio-web"),
  string("service.version", VERSION),
  string("service.instance.id", INSTANCE),
  string("vcs.revision", COMMIT),
  ...extra,
]

const virtualSpan = (overrides: Record<string, unknown> = {}) => ({
  traceId: TRACE,
  spanId: SPAN_ID,
  name: "web_vitals",
  kind: 1,
  startTimeUnixNano: "1700000000000000000",
  endTimeUnixNano: "1700000000001000000",
  attributes: [
    string("page.route", "home_en"),
    string("web_vital.name", "LCP"),
    double("web_vital.value", 1234.5),
    string("web_vital.rating", "good"),
  ],
  ...overrides,
})

const errorSpan = (overrides: Record<string, unknown> = {}) => ({
  traceId: TRACE,
  spanId: "e".repeat(16),
  name: "js_error",
  kind: 1,
  startTimeUnixNano: "1700000000000000000",
  endTimeUnixNano: "1700000000001000000",
  attributes: [
    string("page.route", "not_found"),
    string("error.type", "error"),
    string("error.fingerprint", FINGERPRINT),
  ],
  ...overrides,
})

const payload = (spans: unknown[] = [virtualSpan()], extraResourceAttrs: unknown[] = []) => ({
  resourceSpans: [
    {
      resource: { attributes: resourceAttributes(extraResourceAttrs) },
      scopeSpans: [
        {
          scope: { name: "portfolio.web.rum", version: "1" },
          spans,
        },
      ],
    },
  ],
})

const replaceResourceAttribute = (
  key: string,
  value: string,
  spans: unknown[] = [virtualSpan()]
) => ({
  resourceSpans: [
    {
      resource: {
        attributes: resourceAttributes().map((attribute) =>
          (attribute as { key: string }).key === key ? string(key, value) : attribute
        ),
      },
      scopeSpans: [
        {
          scope: { name: "portfolio.web.rum", version: "1" },
          spans,
        },
      ],
    },
  ],
})

const validate = (value: unknown, options: RumValidationOptions = OPTIONS) =>
  validateRumPayload(Buffer.from(JSON.stringify(value)), options)

const expectInvalid = (value: unknown, options?: RumValidationOptions) => {
  const result = validate(value, options)
  expect(result.ok).toBe(false)
  return result
}

describe("validateRumPayload", () => {
  it("accepts a valid payload and rebuilds only the closed envelope", () => {
    const result = validate(payload([virtualSpan(), errorSpan()]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.replaced).toBe(false)
    expect(result.spanCount).toBe(2)
    expect(result.payload).toEqual({
      resourceSpans: [
        {
          resource: {
            attributes: [
              string("service.name", "portfolio-web"),
              string("service.version", VERSION),
              string("service.instance.id", INSTANCE),
              string("vcs.revision", COMMIT),
              string("deployment.environment", "production"),
            ],
          },
          scopeSpans: [
            {
              scope: { name: "portfolio.web.rum", version: "1" },
              spans: [virtualSpan(), errorSpan()],
            },
          ],
        },
      ],
    })
  })

  it("accepts a valid event with blog_post_pt_br and keeps rejecting a raw path", () => {
    const validEvent = virtualSpan({
      attributes: [
        string("page.route", "blog_post_pt_br"),
        string("web_vital.name", "LCP"),
        double("web_vital.value", 1234.5),
        string("web_vital.rating", "good"),
      ],
    })
    expect(validate(payload([validEvent])).ok).toBe(true)
    const rawPath = virtualSpan({
      attributes: [
        string("page.route", "/pt-br/blog/artigo-ficticio"),
        string("web_vital.name", "LCP"),
        double("web_vital.value", 1234.5),
        string("web_vital.rating", "good"),
      ],
    })
    expect(validate(payload([rawPath])).ok).toBe(false)
  })

  it("accepts the 3 legacy and 12 new closed routes in both web_vitals and js_error", () => {
    const routes = [
      "home_en",
      "home_pt_br",
      "not_found",
      "about_en",
      "about_pt_br",
      "experience_en",
      "experience_pt_br",
      "projects_en",
      "projects_pt_br",
      "blog_en",
      "blog_pt_br",
      "blog_post_en",
      "blog_post_pt_br",
      "contact_en",
      "contact_pt_br",
    ]
    expect(routes).toHaveLength(15)
    for (const route of routes) {
      const vitalResult = validate(
        payload([
          virtualSpan({
            attributes: [
              string("page.route", route),
              string("web_vital.name", "LCP"),
              double("web_vital.value", 1234.5),
              string("web_vital.rating", "good"),
            ],
          }),
        ])
      )
      expect(vitalResult.ok, `web_vitals ${route}`).toBe(true)
      if (vitalResult.ok) {
        expect(
          vitalResult.payload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
        ).toContainEqual(string("page.route", route))
      }

      const errorResult = validate(
        payload([
          errorSpan({
            attributes: [string("page.route", route), string("error.type", "error")],
          }),
        ])
      )
      expect(errorResult.ok, `js_error ${route}`).toBe(true)
      if (errorResult.ok) {
        expect(
          errorResult.payload.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
        ).toContainEqual(string("page.route", route))
      }
    }
  })

  it("rejects raw paths, slugs, searches, filters and unknown routes in both span types", () => {
    const invalidRoutes = [
      "/pt-br/blog/artigo-ficticio",
      "blog_post_pt_br/artigo-ficticio",
      "blog_pt_br?q=busca-ficticia",
      "projects_en?filter=ensaio-ficticio",
      "unknown_route_en",
    ]
    for (const route of invalidRoutes) {
      expect(
        validate(
          payload([
            virtualSpan({
              attributes: [
                string("page.route", route),
                string("web_vital.name", "LCP"),
                double("web_vital.value", 1234.5),
                string("web_vital.rating", "good"),
              ],
            }),
          ])
        ),
        `web_vitals ${route}`
      ).toMatchObject({ ok: false, reason: "invalid", replaced: false })
      expect(
        validate(
          payload([
            errorSpan({
              attributes: [string("page.route", route), string("error.type", "error")],
            }),
          ])
        ),
        `js_error ${route}`
      ).toMatchObject({ ok: false, reason: "invalid", replaced: false })
    }
  })

  it("strips and replaces deployment.environment with any value or type and marks replacement", () => {
    const values: unknown[] = [
      { stringValue: "evil-sentinel" },
      { intValue: "123" },
      { boolValue: true },
      { arrayValue: { values: [] } },
      { kvlistValue: { values: [] } },
      { bytesValue: "AAAA" },
      "not-even-an-otlp-value",
      null,
      42,
      { nested: { sentinel: "deployment-sentinel" } },
    ]
    for (const value of values) {
      for (const entry of [
        { key: "deployment.environment", value },
        { key: "deployment.environment", value, extra: "structural-sentinel" },
      ]) {
        const result = validate(payload([virtualSpan()], [entry]))
        expect(result.ok).toBe(true)
        if (!result.ok) continue
        expect(result.replaced).toBe(true)
        const serialized = JSON.stringify(result.payload)
        expect(serialized).not.toContain("deployment-sentinel")
        expect(serialized).not.toContain("evil-sentinel")
        if (result.ok) {
          const output = result.payload as OtlpPayload
          expect(output.resourceSpans[0]?.resource.attributes).toContainEqual(
            string("deployment.environment", "production")
          )
        }
      }
    }
  })

  it("stamps preview and isolated environments from the runtime", () => {
    for (const environment of ["preview", "isolated"]) {
      const result = validate(payload(), {
        deploymentEnvironment: environment,
        acceptedVersionPairs: OPTIONS.acceptedVersionPairs,
        nowMs: NOW_MS,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      expect(result.payload.resourceSpans[0]?.resource.attributes).toContainEqual(
        string("deployment.environment", environment)
      )
    }
  })

  it("allows the reserved deployment.environment in a span attribute too", () => {
    const span = virtualSpan()
    span.attributes.push(string("deployment.environment", "evil-span-sentinel"))
    const result = validate(payload([span]))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.replaced).toBe(true)
    expect(JSON.stringify(result.payload)).not.toContain("evil-span-sentinel")
  })

  it("accepts the error span with and without error.fingerprint", () => {
    const withoutFingerprint = errorSpan({
      attributes: [string("page.route", "home_pt_br"), string("error.type", "resource")],
    })
    expect(validate(payload([withoutFingerprint])).ok).toBe(true)
    expect(validate(payload([errorSpan()])).ok).toBe(true)
  })

  it("enforces value boundaries for both vitals and errors", () => {
    for (const [name, value, accepted] of [
      ["LCP", 0, true],
      ["LCP", 600_000, true],
      ["LCP", -0.01, false],
      ["LCP", 600_000.01, false],
      ["INP", 200, true],
      ["INP", 600_001, false],
      ["CLS", 0, true],
      ["CLS", 1, true],
      ["CLS", 1.0001, false],
      ["CLS", -0.0001, false],
    ] as const) {
      const span = virtualSpan({
        attributes: [
          string("page.route", "home_en"),
          string("web_vital.name", name),
          double("web_vital.value", value),
          string("web_vital.rating", "good"),
        ],
      })
      expect(validate(payload([span])).ok, `${name} ${value}`).toBe(accepted)
    }
    for (const rating of ["good", "needs-improvement", "poor"]) {
      const span = virtualSpan({
        attributes: [
          string("page.route", "home_en"),
          string("web_vital.name", "LCP"),
          double("web_vital.value", 1),
          string("web_vital.rating", rating),
        ],
      })
      expect(validate(payload([span])).ok).toBe(true)
    }
  })

  it("rejects unknown spans, routes, enums, types and IDs", () => {
    expectInvalid(payload([virtualSpan({ name: "unknown" })]))
    expectInvalid(payload([virtualSpan({ kind: 2 })]))
    expectInvalid(payload([virtualSpan({ kind: "1" })]))
    expectInvalid(payload([virtualSpan({ traceId: "0".repeat(32) })]))
    expectInvalid(payload([virtualSpan({ traceId: "C".repeat(32) })]))
    expectInvalid(payload([virtualSpan({ traceId: "c".repeat(31) })]))
    expectInvalid(payload([virtualSpan({ spanId: "0".repeat(16) })]))
    expectInvalid(payload([virtualSpan({ spanId: "d".repeat(15) })]))
    expectInvalid(payload([virtualSpan({ startTimeUnixNano: -1 })]))
    expectInvalid(payload([virtualSpan({ startTimeUnixNano: "1.5" })]))
    expectInvalid(payload([virtualSpan({ startTimeUnixNano: "18446744073709551616" })]))
    expectInvalid(
      payload([
        virtualSpan({
          startTimeUnixNano: "1700000000001000000",
          endTimeUnixNano: "1700000000000000000",
        }),
      ])
    )
    const badRoute = virtualSpan({
      attributes: [
        string("page.route", "/?token=secret"),
        string("web_vital.name", "LCP"),
        double("web_vital.value", 1),
        string("web_vital.rating", "good"),
      ],
    })
    expectInvalid(payload([badRoute]))
    const badRating = virtualSpan({
      attributes: [
        string("page.route", "home_en"),
        string("web_vital.name", "LCP"),
        double("web_vital.value", 1),
        string("web_vital.rating", "great"),
      ],
    })
    expectInvalid(payload([badRating]))
    const badName = virtualSpan({
      attributes: [
        string("page.route", "home_en"),
        string("web_vital.name", "FCP"),
        double("web_vital.value", 1),
        string("web_vital.rating", "good"),
      ],
    })
    expectInvalid(payload([badName]))
    const intValue = virtualSpan({
      attributes: [
        string("page.route", "home_en"),
        string("web_vital.name", "LCP"),
        pair("web_vital.value", { intValue: "1" }),
        string("web_vital.rating", "good"),
      ],
    })
    expectInvalid(payload([intValue]))
    const stringValue = virtualSpan({
      attributes: [
        string("page.route", "home_en"),
        string("web_vital.name", "LCP"),
        string("web_vital.value", "1"),
        string("web_vital.rating", "good"),
      ],
    })
    expectInvalid(payload([stringValue]))
    expectInvalid(payload([errorSpan({ attributes: [string("page.route", "home_en")] })]))
    expectInvalid(
      payload([
        errorSpan({
          attributes: [
            string("page.route", "home_en"),
            string("error.type", "other"),
            string("error.fingerprint", FINGERPRINT),
          ],
        }),
      ])
    )
    expectInvalid(
      payload([
        errorSpan({
          attributes: [
            string("page.route", "home_en"),
            string("error.type", "error"),
            string("error.fingerprint", "e".repeat(63)),
          ],
        }),
      ])
    )
  })

  it("rejects structural fields outside the minimal closed envelope", () => {
    const topExtras = ["schemaUrl", "resourceMetrics", "resourceLogs", "droppedAttributesCount"]
    for (const extra of topExtras) {
      expectInvalid({ ...payload(), [extra]: [] })
    }
    const resourceSpanExtras = ["schemaUrl", "resourceLogs", "droppedAttributesCount"]
    for (const extra of resourceSpanExtras) {
      const value = payload()
      Object.assign(value.resourceSpans[0]!, { [extra]: [] })
      expectInvalid(value)
    }
    for (const extra of [
      "schemaUrl",
      "droppedAttributesCount",
      "flags",
      "parentSpanId",
      "traceState",
      "status",
      "events",
      "links",
    ]) {
      expectInvalid(payload([virtualSpan({ [extra]: [] })]))
    }
    const scoped = payload()
    Object.assign(scoped.resourceSpans[0]!.scopeSpans[0]!.scope, { schemaUrl: "x" })
    expectInvalid(scoped)
    const resourceExtra = payload()
    Object.assign(resourceExtra.resourceSpans[0]!.resource, { droppedAttributesCount: 0 })
    expectInvalid(resourceExtra)
    const attrExtra = payload()
    Object.assign(attrExtra.resourceSpans[0]!.resource.attributes[0] as Record<string, unknown>, {
      extra: "x",
    })
    expectInvalid(attrExtra)
  })

  it("rejects an invalid service.name in place and an invalid scope name or version", () => {
    for (const serviceName of ["portfolio-other", "portfolio-web ", "portfolio-api", ""]) {
      expectInvalid(replaceResourceAttribute("service.name", serviceName))
    }
    const wrongScopeName = payload()
    Object.assign(wrongScopeName.resourceSpans[0]!.scopeSpans[0]!.scope, { name: "other" })
    expectInvalid(wrongScopeName)
    const wrongScopeVersion = payload()
    Object.assign(wrongScopeVersion.resourceSpans[0]!.scopeSpans[0]!.scope, { version: "2" })
    expectInvalid(wrongScopeVersion)
    const missingScopeName = payload()
    delete (missingScopeName.resourceSpans[0]!.scopeSpans[0]!.scope as { name?: string }).name
    expectInvalid(missingScopeName)
    const missingScopeVersion = payload()
    delete (missingScopeVersion.resourceSpans[0]!.scopeSpans[0]!.scope as { version?: string })
      .version
    expectInvalid(missingScopeVersion)
  })

  it("rejects unknown attributes and duplicate attribute keys", () => {
    expectInvalid(payload([virtualSpan()], [string("unknown.attr", "x")]))
    const duplicateResource = payload()
    duplicateResource.resourceSpans[0]!.resource.attributes.push(
      string("service.name", "portfolio-web")
    )
    expectInvalid(duplicateResource)
    const duplicateSpan = virtualSpan()
    duplicateSpan.attributes.push(string("page.route", "home_en"))
    expectInvalid(payload([duplicateSpan]))
    const unknownSpan = virtualSpan()
    unknownSpan.attributes.push(string("user.name", "Zelda Unique"))
    expectInvalid(payload([unknownSpan]))
  })

  it("validates descriptor version and SHA pairs, including contingency pairs without cross combinations", () => {
    const observed = { serviceVersion: "1.2.4", vcsRevision: "f".repeat(40) }
    const both = {
      deploymentEnvironment: "preview",
      acceptedVersionPairs: [{ serviceVersion: VERSION, vcsRevision: COMMIT }, observed],
      nowMs: NOW_MS,
    }
    const withVersion = (version: string, revision: string) =>
      payload(
        [virtualSpan()],
        [string("service.version", version), string("vcs.revision", revision)]
      )
    // Duplicate resource keys are rejected; build the resource directly instead.
    const custom = (version: string, revision: string) => ({
      resourceSpans: [
        {
          resource: {
            attributes: [
              string("service.name", "portfolio-web"),
              string("service.version", version),
              string("service.instance.id", INSTANCE),
              string("vcs.revision", revision),
            ],
          },
          scopeSpans: [
            { scope: { name: "portfolio.web.rum", version: "1" }, spans: [virtualSpan()] },
          ],
        },
      ],
    })
    expect(withVersion(VERSION, COMMIT)).toBeDefined()
    expect(validate(custom(VERSION, COMMIT), both).ok).toBe(true)
    expect(validate(custom(observed.serviceVersion, observed.vcsRevision), both).ok).toBe(true)
    expect(validate(custom(VERSION, observed.vcsRevision), both).ok).toBe(false)
    expect(validate(custom(observed.serviceVersion, COMMIT), both).ok).toBe(false)
    expect(validate(custom(observed.serviceVersion, observed.vcsRevision), OPTIONS).ok).toBe(false)
    expect(validate(custom(`${VERSION}+sha`, COMMIT), both).ok).toBe(false)
    expect(validate(custom(VERSION, COMMIT.toUpperCase()), both).ok).toBe(false)
    expect(validate(custom(VERSION, "a".repeat(39)), both).ok).toBe(false)
  })

  it("rejects PII, addresses and cookies in every allowed string field", () => {
    const values = [
      "203.0.113.7",
      "2001:db8::1",
      "cookie=session-sentinel",
      "user@example.com",
      "https://example.test/?q=secret",
      "Zelda Unique",
    ]
    for (const pii of values) {
      expect(validate(replaceResourceAttribute("service.name", pii)).ok).toBe(false)
      expect(validate(replaceResourceAttribute("service.version", pii)).ok).toBe(false)
      expect(validate(replaceResourceAttribute("service.instance.id", pii)).ok).toBe(false)
      expect(validate(replaceResourceAttribute("vcs.revision", pii)).ok).toBe(false)
      for (const attributes of [
        [
          string("page.route", pii),
          string("web_vital.name", "LCP"),
          double("web_vital.value", 1),
          string("web_vital.rating", "good"),
        ],
        [
          string("page.route", "home_en"),
          string("web_vital.name", pii),
          double("web_vital.value", 1),
          string("web_vital.rating", "good"),
        ],
        [
          string("page.route", "home_en"),
          string("web_vital.name", "LCP"),
          double("web_vital.value", 1),
          string("web_vital.rating", pii),
        ],
      ]) {
        expect(validate(payload([virtualSpan({ attributes })])).ok).toBe(false)
      }
      for (const attributes of [
        [string("page.route", pii), string("error.type", "error")],
        [string("page.route", "home_en"), string("error.type", pii)],
        [
          string("page.route", "home_en"),
          string("error.type", "error"),
          string("error.fingerprint", pii),
        ],
      ]) {
        expect(validate(payload([errorSpan({ attributes })])).ok).toBe(false)
      }
    }
  })

  it("enforces the batch span limit", () => {
    const spans = Array.from({ length: MAX_SPANS }, () => virtualSpan())
    expect(validate(payload(spans)).ok).toBe(true)
    const result = validate(payload([...spans, virtualSpan()]))
    expect(result).toMatchObject({ ok: false, reason: "too_many_spans" })
    expectInvalid(payload([]))
  })

  it("enforces the timestamp window of 24 h past to 5 min future around the injected clock", () => {
    const nowNs = BigInt(NOW_MS) * 1_000_000n
    const past = 24n * 60n * 60n * 1_000_000_000n
    const future = 5n * 60n * 1_000_000_000n
    const withTimes = (start: bigint, end: bigint, extra: Record<string, unknown>[] = []) =>
      validate(
        payload(
          [
            virtualSpan({
              startTimeUnixNano: start.toString(),
              endTimeUnixNano: end.toString(),
            }),
          ],
          extra
        )
      )
    expect(withTimes(nowNs - past, nowNs).ok).toBe(true)
    expect(withTimes(nowNs - past - 1n, nowNs).ok).toBe(false)
    expect(withTimes(nowNs, nowNs + future).ok).toBe(true)
    expect(withTimes(nowNs, nowNs + future + 1n).ok).toBe(false)
    expect(withTimes(nowNs, nowNs).ok).toBe(true)
    expect(withTimes(0n, 0n).ok).toBe(false)
    expect(withTimes((1n << 64n) - 1n, (1n << 64n) - 1n).ok).toBe(false)
    expect(withTimes(nowNs - 1_000n, nowNs - 2_000n).ok).toBe(false)
    const valid = virtualSpan({ spanId: "1".repeat(16) })
    const invalid = virtualSpan({
      spanId: "2".repeat(16),
      startTimeUnixNano: (nowNs + future + 1n).toString(),
      endTimeUnixNano: (nowNs + future + 2n).toString(),
    })
    const batch = validate(payload([valid, invalid]))
    expect(batch.ok).toBe(false)
    if (!batch.ok) expect(batch.reason).toBe("invalid")
  })

  it("marks replacement before rejecting an earlier invalid attribute or too many spans", () => {
    const invalidFirst = replaceResourceAttribute("service.version", "1.2.3", [virtualSpan()])
    invalidFirst.resourceSpans[0]!.resource.attributes[1] = pair("service.version", {
      intValue: "1",
    })
    invalidFirst.resourceSpans[0]!.resource.attributes.push(
      string("deployment.environment", "staging-sentinel")
    )
    expect(validate(invalidFirst)).toMatchObject({
      ok: false,
      reason: "invalid",
      replaced: true,
    })

    const spans = Array.from({ length: MAX_SPANS + 1 }, () => virtualSpan())
    const tooMany = payload(spans, [string("deployment.environment", "staging-sentinel")])
    expect(validate(tooMany)).toMatchObject({
      ok: false,
      reason: "too_many_spans",
      replaced: true,
    })
  })

  it("rejects malformed bodies and reports replacement when the reserved field was scanned", () => {
    for (const body of [
      Buffer.from("not json"),
      Buffer.from(""),
      Buffer.from([0xff]),
      Buffer.from('{"a":1,"a":2}'),
      Buffer.from('{"__proto__":{}}'),
    ]) {
      expect(validateRumPayload(body, OPTIONS)).toEqual({
        ok: false,
        reason: "invalid",
        replaced: false,
      })
    }
    const body = Buffer.from(
      JSON.stringify(payload([virtualSpan()], [string("deployment.environment", "production")]))
    )
    const broken = body.toString("utf8").replace('"kind":1', '"kind":2')
    const result = validateRumPayload(Buffer.from(broken), OPTIONS)
    expect(result.ok).toBe(false)
    // The reserved field was scanned before the span failed validation.
    expect(result.replaced).toBe(true)
  })
})
