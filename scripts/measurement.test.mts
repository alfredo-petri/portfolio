import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { isDeepStrictEqual } from "node:util"

import { OTHER } from "../apps/web/measure/evidence.ts"
import { gzipTotal } from "../apps/web/measure/judge.ts"
import type { Surface } from "../apps/web/measure/plan.ts"
import { RF2_BUDGETS } from "../apps/web/measure/samples.ts"
import { addressOf } from "../apps/web/measure/script-names.ts"
import { goodParts, handOver, measured, own } from "./measurement-fixture.mts"
import {
  type MeasurementPart,
  type Producer,
  readProducer,
  verifyMeasurements,
} from "./measurement.mts"
import { sha256Digest } from "./release-descriptor.mts"

const ROOT = resolve(import.meta.dirname, "..")
const RUN: Producer = {
  repository: "owner/project",
  runId: "42",
  attempt: 1,
  commit: "a".repeat(40),
  tree: "b".repeat(40),
}

const check = (
  t: TestContext,
  change: (parts: Record<Surface, MeasurementPart>) => void = () => {},
  {
    current = RUN,
    attempts = {},
    after = () => {},
  }: {
    current?: Producer
    attempts?: Partial<Record<Surface, number>>
    after?: (directory: string, needs: ReturnType<typeof handOver>) => void
  } = {}
) => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-measurement-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const parts = goodParts(RUN, undefined, attempts)
  change(parts)
  const needs = handOver(directory, parts)
  after(directory, needs)
  return verifyMeasurements({ directory, needs, current })
}

describe("measurements that the last job judges again (CA-35, CA-40)", () => {
  it("approve with every sample of the plan, and the report shows them all", (t) => {
    const { problems, report } = check(t)
    assert.deepEqual(problems, [])
    assert.match(report, /^# .*: approved/)
    assert.match(report, /## RF1: 18 samples/)
    assert.match(report, /## RF2: 8 samples/)
    assert.match(report, /## RUM: 16 proofs/)
    assert.match(report, /attempts static 1, real 1, test 1/)
  })

  it("fail without the file of a job, with a changed one or with one more", (t) => {
    for (const surface of ["static", "real", "test"] as const) {
      const path = (directory: string) => join(directory, `${surface}.json`)
      const absent = check(t, undefined, { after: (directory) => rmSync(path(directory)) })
      assert.ok(absent.problems.includes(`measurement of the ${surface} pages is missing`))
      assert.ok(absent.problems.some((problem) => problem.includes(`${surface} home en light`)))
      const changed = check(t, undefined, {
        after: (directory) =>
          writeFileSync(
            path(directory),
            readFileSync(path(directory), "utf8").replace("0.95", "0.96")
          ),
      })
      assert.match(changed.problems[0] ?? "", /is not the one that the job [\w-]+ made/, surface)
    }
    const extra = check(t, undefined, {
      after: (directory) => cpSync(join(directory, "real.json"), join(directory, "real-1.json")),
    })
    assert.deepEqual(extra.problems, ["measurements: 1 more than the expected files"])
    const none = check(t, undefined, {
      after: (directory) => rmSync(directory, { recursive: true }),
    })
    assert.equal(none.problems.filter((problem) => problem.endsWith("is missing")).length, 3)
  })

  it("fail when a job published nothing about its file", (t) => {
    for (const job of ["static", "images", "test-image"]) {
      const { problems } = check(t, undefined, {
        after: (_, needs) => {
          needs[job] = { result: "success" }
        },
      })
      assert.ok(problems.length > 0, job)
    }
  })

  it("keep the older attempt of the jobs that did not run again", (t) => {
    const second = { ...RUN, attempt: 2 }
    // Only the job of the test image had failed.
    assert.deepEqual(check(t, undefined, { current: second, attempts: { test: 2 } }).problems, [])
    // Only the static one had failed.
    assert.deepEqual(check(t, undefined, { current: second, attempts: { static: 2 } }).problems, [])
    assert.deepEqual(check(t, undefined, { current: second }).problems, [])
  })

  it("refuse a mixture of attempts, also with the hash that its job published", (t) => {
    const attempt = (value: string) => (_: string, needs: ReturnType<typeof handOver>) => {
      const { images } = needs
      if (images?.outputs) images.outputs.attempt = value
    }
    assert.deepEqual(
      check(t, undefined, { after: attempt("2") }).problems[0],
      "measurement of the real pages is of another attempt"
    )
    assert.match(
      check(t, undefined, { attempts: { test: 2 } }).problems[0] ?? "",
      /test pages is of another attempt/
    )

    // The images ran again and the test image did not: it still points to the ones of before.
    const stale = check(
      t,
      ({ test }) => {
        if (test.subject.kind === "test") test.subject.realSha256 = `sha256:${"9".repeat(64)}`
      },
      { current: { ...RUN, attempt: 2 }, attempts: { real: 2 } }
    )
    assert.deepEqual(stale.problems, [
      "the test image was compared with another measurement of the real one",
    ])
    const beside = check(t, ({ test }) => {
      if (test.subject.kind === "test") test.subject.transferSha256 = `sha256:${"9".repeat(64)}`
    })
    assert.deepEqual(beside.problems, [
      "the test image ran beside other images than the ones of this run",
    ])
    const descriptor = check(t, ({ test }) => {
      if (test.subject.kind === "test") test.subject.descriptorSha256 = `sha256:${"9".repeat(64)}`
    })
    assert.deepEqual(descriptor.problems, ["the two images have different descriptors"])
  })

  it("refuse a file of another run, commit, tree or repository", (t) => {
    for (const [key, value] of [
      ["repository", "other/project"],
      ["runId", "41"],
      ["commit", "c".repeat(40)],
      ["tree", "d".repeat(40)],
    ] as const) {
      const { problems } = check(t, ({ real }) => {
        real.producer = { ...real.producer, [key]: value }
      })
      assert.equal(problems[0], `measurement of the real pages is of another ${key}`)
    }
  })

  it("refuse a file with another form, or with the samples of other pages", (t) => {
    const changes: [string, (parts: Record<Surface, MeasurementPart>) => void][] = [
      ["swapped", (parts) => ([parts.real, parts.test] = [parts.test, parts.real])],
      ["one more field", ({ real }) => Object.assign(real, { approved: true })],
      ["the version of before", ({ real }) => Object.assign(real, { version: 12 })],
      ["no producer", ({ real }) => Object.assign(real, { producer: {} })],
      ["a server elsewhere", ({ real }) => Object.assign(real, { base: "https://example.com" })],
      ["an invalid digest", ({ real }) => Object.assign(real.subject, { webDigest: "latest" })],
      ["samples of the static pages", ({ real, static: own }) => real.rf1.push(...own.rf1)],
      ["a sample that is not one", ({ real }) => real.rf2.push(null as never)],
      // They are only for the log of the job that measured.
      ["a sample with metrics", ({ real }) => Object.assign(real.rf1[0] ?? {}, { metrics: {} })],
      [
        "a sample without its scripts",
        ({ real }) => Object.assign(real.rf2[0] ?? {}, { external: null }),
      ],
    ]
    for (const [name, change] of changes) {
      // The whole file is out, so what it does not prove is missing too.
      const { problems } = check(t, change)
      assert.match(
        problems[0] ?? "",
        /^measurement of the (?:static|real|test) pages (?:is|has|does not say) /,
        name
      )
      assert.ok(problems.length > 5, name)
    }
  })

  it("refuse a size or a place that cannot be, with the hash that its job published", (t) => {
    type Sample = MeasurementPart["rf2"][number]
    const change = (key: "external" | "inline" | "inert" | "added", values: object) =>
      check(t, (parts) => {
        for (const surface of ["real", "test"] as const) {
          parts[surface].rf2 = parts[surface].rf2.map((sample): Sample => {
            const size = measured("something")
            const { sha256 } = size
            const entry = {
              external: {
                address: own("/x.js"),
                from: [],
                received: 1,
                ...{ textSha256: sha256, moduleTextSha256: sha256 },
                ...size,
              },
              inline: { position: 7, runs: 1, type: "classic", ...size },
              inert: { position: 7, runs: 0, type: "application/json", ...size },
              added: { type: "classic", address: { kind: "none", sha256: null }, ...size },
            }[key]
            if (key === "added") {
              const documents = sample.documents.map((document) => ({
                ...document,
                added: [...document.added, { ...entry, ...values } as never],
              }))
              return { ...sample, documents }
            }
            const one = { ...entry, ...values }
            // Somebody asked for it.
            const { address, from, ...more } = one as unknown as Sample["external"][number]
            const { sha256: body, textSha256 } = more
            const asked = {
              way: [address],
              file: { address, from, sha256: body, textSha256 },
              times: 9,
              ahead: 0,
            }
            const documents = sample.documents.map((document) => ({
              ...document,
              asked: [...document.asked, ...(key === "external" ? [asked] : [])],
            }))
            return { ...sample, documents, [key]: [...sample[key], one] }
          })
        }
      }).problems
    // An empty script is a real one. The first place of the document is one too, and is already taken.
    for (const key of ["external", "inline", "inert", "added"] as const) {
      const empty = measured("")
      assert.deepEqual([empty.bytes, empty.gzip], [0, 20])
      const codes = { textSha256: empty.sha256, moduleTextSha256: empty.sha256 }
      assert.deepEqual(change(key, key === "external" ? { ...empty, ...codes } : empty), [], key)
      for (const values of [
        ...[-1, 1.5, "9", null, 2 ** 53].map((bytes) => ({ bytes })),
        // It would hide what another script adds to the total.
        ...[-100_000, 0, 1.5, "3"].map((gzip) => ({ gzip })),
        ...[["a".repeat(64)], "A".repeat(64), "a".repeat(63)].map((sha256) => ({ sha256 })),
      ]) {
        const problems = change(key, values)
        const label = `${key} ${JSON.stringify(values)}`
        assert.equal(
          problems[0],
          "measurement of the real pages has a sample that is not one",
          label
        )
      }
    }
    for (const textSha256 of [undefined, null, "", "x", "A".repeat(64), ["a".repeat(64)]]) {
      for (const values of [{ textSha256 }, { moduleTextSha256: textSha256 }]) {
        assert.match(change("external", values)[0] ?? "", /has a sample that is not one/)
      }
    }
    for (const key of ["inline", "inert"] as const) {
      for (const runs of [-1, 0.5, "1", null]) {
        assert.match(change(key, { runs })[0] ?? "", /has a sample that is not one/)
      }
    }
    // What a document ran: of a file that arrived, that many times and in a single page.
    type Documents = Sample["documents"]
    const documents = (values: (documents: Documents) => unknown) =>
      check(t, ({ real }) => {
        real.rf2 = real.rf2.map((sample) => ({
          ...sample,
          documents: values(sample.documents) as Documents,
        }))
      }).problems
    const run = (values: object) =>
      documents((all) =>
        all.map((document) => ({
          ...document,
          files: document.files.map((file) => ({ ...file, ...values })),
        }))
      )
    assert.deepEqual(run({}), [])
    const file = {
      ...{ address: own("/x.js"), from: [] },
      ...{ sha256: "a".repeat(64), textSha256: "a".repeat(64) },
    }
    for (const problems of [
      ...[-1, 0.5, "1", null, undefined, 0].map((module) => run({ module })),
      ...[file, { ...file, from: [file.address] }, null, {}].map((other) => run({ file: other })),
      ...[{ more: 1 }, { address: null }, { address: "/x.js" }].map(run),
      ...[1, null, {}, [], [null], [{ frame: null }]].map((all) => documents(() => all)),
      ...[null, [{}], [{ way: [file.address], file, times: 1, ahead: 0 }]].map((asked) =>
        documents((all) => all.map((document) => ({ ...document, asked })))
      ),
      documents((all) => all.map(({ frame, files, added }) => ({ frame, files, added }))),
      documents((all) => [...all, ...all]),
      documents((all) => all.map((document) => ({ ...document, frame: own("/x") }))),
      documents((all) => all.map((document) => ({ ...document, name: "x" }))),
      documents((all) => [...all, { frame: own("/x"), files: [], asked: [], added: [] }]),
    ]) {
      assert.match(problems[0] ?? "", /has a sample that is not one/)
    }
    for (const key of ["inline", "inert"] as const) {
      for (const position of [-1, 0.5, "0"]) {
        assert.match(change(key, { position })[0] ?? "", /has a sample that is not one/)
      }
    }
    const refused = /has a sample that is not one/
    for (const received of [0, -1, 1.5, "1", null]) {
      assert.match(change("external", { received })[0] ?? "", refused)
    }
    for (const [key, runs] of [
      ["inline", 2],
      ["inert", 1],
    ] as const) {
      assert.match(change(key, { runs })[0] ?? "", refused)
    }
    for (const [key, type] of [
      ["added", "text/plain"],
      ["inline", "application/json"],
      ["inert", "classic"],
    ] as const) {
      assert.match(change(key, { type })[0] ?? "", refused)
    }
  })

  it("refuse a name that a page could have written, without repeating it", (t) => {
    const secret = "SENTINEL-7c1e90"
    const sha256 = "a".repeat(64)
    const renamed = (
      change: Partial<Record<"address" | "missing" | "unmeasured" | "type", unknown>>
    ) =>
      check(t, ({ real }) => {
        real.rf2 = real.rf2.map((sample) => ({
          ...sample,
          ...(change.missing === undefined ? {} : { missing: [change.missing as never] }),
          ...(change.unmeasured === undefined ? {} : { unmeasured: [change.unmeasured as never] }),
          external: sample.external.map((entry) => ({
            ...entry,
            address: (change.address ?? entry.address) as never,
          })),
          // The runs and the tag are of the same file.
          documents: sample.documents.map((document) => ({
            ...document,
            files: document.files.map((run) => ({
              ...run,
              address: (change.address ?? run.address) as never,
              file: { ...run.file, address: (change.address ?? run.file.address) as never },
            })),
            asked: document.asked.map((one) => ({
              ...one,
              way: one.way.map((address) => (change.address ?? address) as never),
              file: { ...one.file, address: (change.address ?? one.file.address) as never },
            })),
          })),
          declared: sample.declared.map((one) => ({
            ...one,
            address: (change.address ?? one.address) as never,
          })),
          inline: sample.inline.map((entry) => ({
            ...entry,
            type: (change.type ?? entry.type) as never,
          })),
        }))
      })
    for (const change of [
      { address: `/${secret}.js` },
      { address: { kind: "own", sha256: secret } },
      { address: { kind: secret, sha256 } },
      { address: { kind: "own", sha256, name: secret } },
      { address: { kind: "data", sha256 } },
      { missing: `/${secret}.js` },
      { missing: { kind: "own", sha256: `/${secret}.js` } },
      { missing: { kind: "blob", sha256: secret } },
      { missing: { kind: "blob", sha256: null } },
      { missing: { kind: "own", sha256, name: secret } },
      { missing: { kind: "none", sha256: null } },
      { unmeasured: secret },
      { type: secret },
    ]) {
      const { problems, report } = renamed(change)
      assert.equal(problems[0], "measurement of the real pages has a sample that is not one")
      assert.doesNotMatch(problems.join() + report, /SENTINEL/)
    }
    // The closed forms are read, and judged.
    for (const kind of ["own", "foreign", "data", "bare", "other", "blob"]) {
      const { problems } = renamed({ missing: { kind, sha256 } })
      assert.equal(
        problems[0],
        `RF2 real home en light: script (${kind} sha256:${sha256}) did not load or run`
      )
    }
    // A file with the name of the RUM and another code is not the RUM.
    const other = renamed({ address: own("/_astro/rum-client.bbbbbbbbbb.js") })
    assert.equal(
      other.problems[0],
      "RF2 real home en light: the RUM was loaded 0 times instead of 1"
    )
  })

  it("refuse anything that is not public evidence, wherever it is, and repeat none of it", (t) => {
    const secret = "SENTINEL-7c1e90"
    type Part = MeasurementPart
    type Page = NonNullable<Part["rf1"][number]["page"]>
    const page = (change: Partial<Record<keyof Page, unknown>>) => (real: Part) => {
      real.rf1 = real.rf1.map((sample) => ({
        ...sample,
        page: { ...sample.page, ...change } as Page,
      }))
    }
    const changes: Record<string, (real: Part) => void> = {
      ...Object.fromEntries(
        [
          "url",
          "lang",
          "title",
          "description",
          "canonical",
          "body",
          "theme",
          "build",
          "status",
        ].map((name) => [`page ${name}`, page({ [name]: secret })])
      ),
      "page headings": page({ headings: [secret] }),
      "page islands": page({ islands: [{ name: secret, hydrated: true }] }),
      "page content-source": page({ contentSource: [secret] }),
      "one more field of the page": page({ [secret]: secret } as never),
      "the final address": (real) => {
        real.rf1 = real.rf1.map((sample) => ({
          ...sample,
          finalUrl: `${sample.finalUrl}?k=${secret}`,
        }))
      },
      "the browser": (real) => {
        real.rf1 = real.rf1.map((sample) => ({
          ...sample,
          browser: `HeadlessChrome/161. ${secret}`,
        }))
      },
      "the error of the run": (real) => {
        real.rf1 = real.rf1.map((sample) => ({ ...sample, error: secret }))
      },
      "the ID of a sample": (real) => {
        real.rf2 = real.rf2.map((sample) => ({ ...sample, id: `real ${secret}` }))
      },
      "the ID of a proof": (real) => {
        real.rum = real.rum.map((proof) => ({ ...proof, id: secret }))
      },
      "the build of the RUM": (real) => {
        real.rum = real.rum.map((proof) => ({ ...proof, build: secret }))
      },
      "the route of the RUM": (real) => {
        real.rum = real.rum.map((proof) => ({ ...proof, route: secret }))
      },
      "the environment": (real) => {
        real.environment = { ...real.environment, Machine: secret }
      },
      "one more line of the environment": (real) => {
        real.environment = { ...real.environment, [secret]: secret }
      },
      "the build of the images": (real) => {
        if (real.subject.kind === "real") real.subject.build = secret
      },
    }
    for (const [name, change] of Object.entries(changes)) {
      const { problems, report } = check(t, ({ real }) => change(real))
      assert.match(problems[0] ?? "", /^measurement of the real pages has /, name)
      assert.doesNotMatch(problems.join() + report, /SENTINEL/, name)
    }

    // A file that cannot be read, with the hash of what it is, and one with a name of its own.
    const broken = check(t, undefined, {
      after: (directory, needs) => {
        const text = `{"version": ${secret}`
        writeFileSync(join(directory, "real.json"), text)
        const { images } = needs
        if (images?.outputs) images.outputs["measurement-sha256"] = sha256Digest(text)
        writeFileSync(join(directory, `${secret}.json`), secret)
      },
    })
    assert.equal(broken.problems[0], "measurements: 1 more than the expected files")
    assert.ok(broken.problems.includes("measurement of the real pages is not JSON"))
    assert.doesNotMatch(broken.problems.join() + broken.report, /SENTINEL/)
  })

  it("judge what a producer only says to be another value", (t) => {
    // What the measurement itself writes of a page that was not the planned one.
    const other = check(t, ({ real }) => {
      real.rf1 = real.rf1.map((sample) => ({
        ...sample,
        page: sample.page && { ...sample.page, title: OTHER },
      }))
      real.environment = { ...real.environment, Machine: OTHER }
    })
    assert.equal(other.problems.length, 6)
    for (const problem of other.problems) {
      assert.match(problem, /^RF1 real home \S+ light run \d: the title is not the expected one$/)
    }
    assert.match(other.report, /\| Machine \(real\) \| not a known one \|/)
  })

  // Each page of an image, as in RF2, with the light ones of RF1 first.
  const THEMES = ["en light", "pt-BR light", "en dark", "pt-BR dark"]

  it("prove the RUM in each theme that is measured, and by the theme that the page had", (t) => {
    type Proof = MeasurementPart["rum"][number]
    const both = (change: (proofs: Proof[]) => unknown[]) =>
      check(t, (parts) => {
        for (const surface of ["real", "test"] as const) {
          parts[surface].rum = change(parts[surface].rum) as Proof[]
        }
      }).problems
    const isDark = ({ id }: Proof) => id.endsWith(" dark desktop")
    const dark = ["real", "test"].flatMap((surface) =>
      ["en", "pt-BR"].map((locale) => `RUM ${surface} home ${locale} dark desktop`)
    )
    assert.deepEqual(
      both((proofs) => proofs),
      []
    )
    // The client is there in both themes, and only starts in the light one.
    assert.deepEqual(
      both((proofs) => proofs.filter((proof) => !isDark(proof))),
      dark.map((name) => `${name}: 0 proofs instead of 1`)
    )
    assert.deepEqual(
      both((proofs) =>
        proofs.map((proof) =>
          isDark(proof) ? { ...proof, sent: 0, build: OTHER, route: OTHER } : proof
        )
      ),
      dark.map((name) => `${name}: it did not start`)
    )
    assert.deepEqual(
      both((proofs) => [...proofs, ...proofs.filter(isDark)]),
      dark.map((name) => `${name}: 2 proofs instead of 1`)
    )
    // The name of a proof does not say which theme its page had.
    assert.deepEqual(
      both((proofs) =>
        proofs.map((proof) => (isDark(proof) ? { ...proof, theme: "light" } : proof))
      ),
      dark.map((name) => `${name}: the theme is not the expected one`)
    )
    const form = /has a sample that is not one/
    for (const theme of ["DARK", "SENTINEL-7c1e90", "", null, undefined, 1, true]) {
      const problems = both((proofs) => proofs.map((proof) => ({ ...proof, theme })))
      assert.match(problems[0] ?? "", form)
      assert.doesNotMatch(problems.join(), /SENTINEL/)
    }
    assert.match(
      both((proofs) => proofs.map((proof) => ({ ...proof, theme: undefined })))[0] ?? "",
      form
    )
    // The static pages are only measured in the light theme.
    const more = check(t, ({ static: own, real }) => own.rum.push(...real.rum.filter(isDark)))
    assert.match(
      more.problems[0] ?? "",
      /^measurement of the static pages has a sample of other pages/
    )
    const old = check(t, ({ real }) => {
      real.version = 9 as typeof real.version
    })
    assert.match(old.problems[0] ?? "", /is not a measurement/)
  })

  it("prove the RUM on the phone of RF1 and on the screen of RF2, by what the browser showed", (t) => {
    type Proof = MeasurementPart["rum"][number]
    const every = (change: (proofs: Proof[], surface: Surface) => unknown[]) =>
      check(t, (parts) => {
        for (const surface of ["static", "real", "test"] as const) {
          parts[surface].rum = change(parts[surface].rum, surface) as Proof[]
        }
      }).problems
    const is = (profile: string) => (proof: Proof) => proof.id.endsWith(` ${profile}`)
    const namesOf = (profile: string) => {
      const names: string[] = []
      every((proofs) => {
        names.push(...proofs.filter(is(profile)).map(({ id }) => `RUM ${id}`))
        return proofs
      })
      return names
    }
    const [mobile, desktop] = [namesOf("mobile"), namesOf("desktop")]
    assert.deepEqual([mobile.length, desktop.length], [6, 10])
    // A client that only starts on a large screen, however the job tells it.
    assert.deepEqual(
      every((proofs) => proofs.filter(is("desktop"))),
      mobile.map((name) => `${name}: 0 proofs instead of 1`)
    )
    assert.deepEqual(
      every((proofs) =>
        proofs.map((proof) =>
          is("mobile")(proof) ? { ...proof, sent: 0, build: OTHER, route: OTHER } : proof
        )
      ),
      mobile.map((name) => `${name}: it did not start`)
    )
    // And one that only starts on a phone.
    assert.deepEqual(
      every((proofs) => proofs.filter(is("mobile"))).toSorted(),
      desktop.map((name) => `${name}: 0 proofs instead of 1`).toSorted()
    )
    // The name of a proof does not say which device its browser was.
    for (const [profile, names] of [
      ["desktop", mobile],
      ["mobile", desktop],
      [OTHER, [...mobile, ...desktop]],
    ] as const) {
      assert.deepEqual(
        every((proofs) => proofs.map((proof) => ({ ...proof, profile }))).toSorted(),
        names.map((name) => `${name}: the profile is not the expected one`).toSorted()
      )
    }
    const swapped = every((proofs) =>
      proofs.map((proof) => ({
        ...proof,
        profile: proof.profile === "mobile" ? "desktop" : "mobile",
      }))
    )
    assert.equal(swapped.length, 16)
    assert.deepEqual(
      every((proofs) => [...proofs, ...proofs.filter(is("mobile"))]),
      mobile.map((name) => `${name}: 2 proofs instead of 1`)
    )
    // RF1 has no dark page, so a dark phone is of no plan. Neither is a proof without a profile in its name.
    for (const id of [
      "real home en dark mobile",
      "real home en light",
      "real home en light tablet",
    ]) {
      const more = check(t, ({ real }) => real.rum.push({ ...real.rum[0], id } as Proof))
      assert.match(
        more.problems[0] ?? "",
        /^measurement of the real pages has a sample of other pages/,
        id
      )
    }
    for (const profile of [
      "Mobile",
      "SENTINEL-7c1e90",
      "",
      null,
      undefined,
      412,
      true,
      ["mobile"],
    ]) {
      const problems = every((proofs) => proofs.map((proof) => ({ ...proof, profile })))
      assert.match(problems[0] ?? "", /has a sample that is not one/)
      assert.doesNotMatch(problems.join(), /SENTINEL|tablet/)
    }
    const loose = every((proofs) => proofs.map((proof) => ({ ...proof, userAgent: "SENTINEL" })))
    assert.match(loose[0] ?? "", /has a sample that is not one/)
    assert.doesNotMatch(loose.join(), /SENTINEL/)
    // The form of before, whole: ten proofs that no profile tells.
    const old = check(t, (parts) => {
      for (const surface of ["static", "real", "test"] as const) {
        Object.assign(parts[surface], {
          version: 11,
          rum: parts[surface].rum.filter(is("desktop")).map((proof) => {
            const { profile, ...before } = proof
            return { ...before, id: proof.id.replace(` ${String(profile)}`, "") }
          }),
        })
      }
    })
    for (const index of [0, 1, 2]) {
      assert.match(old.problems[index] ?? "", /^measurement of the \w+ pages is not a measurement$/)
    }
  })

  it("prove the RUM with the build of the checkout, or with the one of the images", (t) => {
    const local = check(t, ({ static: own }) => {
      own.rf1 = own.rf1.map((sample) => ({
        ...sample,
        page: sample.page && { ...sample.page, build: "0.4.2+local" },
      }))
      own.rum = own.rum.map((proof) => ({ ...proof, sent: 0, build: OTHER, route: OTHER }))
    })
    assert.equal(local.problems.length, 10)
    assert.match(
      local.problems[0] ?? "",
      /^RF1 static home en light run 1: the build is not the expected one$/
    )
    assert.match(
      local.problems.at(-1) ?? "",
      /^RUM static home pt-BR light mobile: it did not start$/
    )
    const none = check(t, ({ static: own }) => (own.rum = []))
    assert.equal(none.problems.length, 4)
    const other = check(t, ({ test }) => {
      if (test.subject.kind === "test") test.subject.build = `1.2.3+${"e".repeat(40)}`
    })
    assert.equal(other.problems[0], "the two images say different builds")
    const invalid = check(t, ({ real }) => (real.rum = [{ ...real.rum[0], sent: -1 } as never]))
    assert.match(invalid.problems[0] ?? "", /has a sample that is not one/)
    // One that breaks the contract refuses the run, and a file that does not count them is not one.
    const broken = check(t, ({ real }) => {
      real.rum = real.rum.map((proof) => ({ ...proof, refused: 2 }))
    })
    assert.deepEqual(
      broken.problems,
      [
        ...THEMES.map((page) => `${page} desktop`),
        ...["en light mobile", "pt-BR light mobile"],
      ].map(
        (page) =>
          `RUM real home ${page}: 2 requests are neither a read nor a message that its endpoint accepts`
      )
    )
    for (const refused of [undefined, null, -1, "0"]) {
      const { problems } = check(t, ({ real }) => {
        real.rum = real.rum.map((proof) => ({ ...proof, refused }) as never)
      })
      assert.match(problems[0] ?? "", /has a sample that is not one/)
    }
  })

  it("refuse a score that its own numbers contradict, apart from one that is only low", (t) => {
    const good = { score: 0.95, points: 9_500, weight: 100 }
    const withScore = (performance: unknown) =>
      check(t, ({ static: own }) => {
        own.rf1[0] = { ...own.rf1[0], performance } as (typeof own.rf1)[number]
      }).problems
    // Either side of an exact half may be what Lighthouse said, and none of them is enough.
    for (const score of [0.94, 0.95]) {
      const [problem, ...more] = withScore({ score, points: 9_450, weight: 100 })
      assert.match(
        problem ?? "",
        /run 1: performance is 0\.945 \(0\.9[45] in Lighthouse\), below 0\.95$/
      )
      assert.deepEqual(more, [])
    }
    assert.deepEqual(withScore(null), [
      "RF1 static home en light run 1: performance was not measured",
    ])
    for (const value of [
      0.95,
      { score: 0.95 },
      { ...good, score: 0.96 },
      { ...good, points: 9_400 },
      { ...good, points: 6_650, weight: 70 },
      { ...good, exact: 0.95 },
    ]) {
      const [problem, ...more] = withScore(value)
      assert.equal(
        problem,
        "measurement of the static pages has a sample that is not one",
        JSON.stringify(value)
      )
      assert.ok(more.length > 5)
    }
  })

  it("judge the samples again: a job cannot approve itself", (t) => {
    const slow = check(t, ({ static: own }) => {
      const [first] = own.rf1
      own.rf1[0] = {
        ...first,
        performance: { score: 0.95, points: 9_460, weight: 100 },
        accessibility: { score: 0.95, points: 17_500, weight: 185 },
      } as (typeof own.rf1)[number]
    })
    assert.deepEqual(slow.problems, [
      "RF1 static home en light run 1: performance is 0.946 (0.95 in Lighthouse), below 0.95",
      "RF1 static home en light run 1: accessibility is 0.9459 (0.95 in Lighthouse), below 0.95",
    ])
    assert.match(
      slow.report,
      /\| static home en light \| 1 \| 0\.946 \| 0\.95 \| 0\.9459 \| 0\.95 \|/
    )
    assert.match(slow.report, /^# .*: refused/)
    // The application that did not load, in both images alike.
    const broken = check(t, (parts) => {
      for (const surface of ["real", "test"] as const) {
        parts[surface].rf2 = parts[surface].rf2.map((sample) => ({
          ...sample,
          missing: [own("/_astro/ThemeToggle.js")],
          page: sample.page && {
            ...sample.page,
            islands: [{ name: "ThemeToggle", hydrated: false }],
          },
        }))
      }
    })
    assert.equal(broken.problems.length, 16)
    assert.match(broken.problems[0] ?? "", /script \(own sha256:[0-9a-f]{64}\) did not load/)
  })

  // The two images say the same of their pages, with nothing missing, and the hash of each file is right.
  type Sample = MeasurementPart["rf2"][number]
  type Page = Sample["documents"][number]
  type Told = {
    files?: string[]
    declared?: Sample["declared"]
    page?: Partial<Page>
    frame?: Partial<Page>
  }
  const SHA = "7".repeat(64)
  const OTHER_SHA = "8".repeat(64)
  /** The digests are only names here, and the sizes are the ones that nine letters have. */
  const { bytes, gzip } = measured("something")
  const SIZE = { bytes, gzip }
  const told = (address: string) =>
    address.startsWith("/") ? own(address) : addressOf("http://own", address)
  const tag = (position: number, type: "classic" | "module", address: string) => ({
    ...{ position, type, address: told(address) },
  })
  /** Written short: the addresses on the network until the one of the file. */
  const fileOf = (short: string, sha256 = SHA, textSha256 = sha256) => {
    const addresses = short.split(" ").map(told)
    const from = addresses.slice(0, -1)
    return { address: addresses.at(-1) ?? told(""), from, sha256, textSha256 }
  }
  /**
   * `!` has another body, `~` the same code in other bytes and `?` the same bytes with another charset, which
   * only a classic script obeys.
   */
  const kindOf = (short: string) => {
    const [name = "", mark] = short.split(/([!~?])$/)
    const [body, text] = {
      "!": [OTHER_SHA, OTHER_SHA],
      "~": [OTHER_SHA, SHA],
      "?": [SHA, OTHER_SHA],
    }[mark ?? ""] ?? [SHA, SHA]
    return fileOf(name, body, text)
  }
  /** What a module reads, which only the bytes say. */
  const moduleTextOf = (short: string) => (short.endsWith("!") ? OTHER_SHA : SHA)
  const ran = (short: string, address: string, classic: number, module = 0, sha256 = SHA) => {
    const file = sha256 === SHA ? kindOf(short) : fileOf(short, sha256)
    const asModule = sha256 === SHA ? moduleTextOf(short) : sha256
    const textSha256 = module > 0 ? asModule : file.textSha256
    return { address: told(address), file, textSha256, classic, module }
  }
  const moved = (short: string, way: string, times = 1, sha256 = SHA, ahead = 0) => {
    const file = sha256 === SHA ? kindOf(short) : fileOf(short, sha256)
    return { way: way.split(" ").map(told), file, times, ahead }
  }
  const code = (type: "classic" | "module", address: string) => ({
    ...{ type, address: told(address), ...SIZE, sha256: SHA },
  })
  /** The requests that a document says, or else one for each time that it ran a file that did not move. */
  const askedBy = ({ files = [], asked }: Partial<Page>): Page["asked"] =>
    asked ??
    files
      .filter(({ file }) => file.from.length === 0)
      .map(({ address, file, classic, module }) => ({
        ...{ way: [address], file, times: classic + module, ahead: 0 },
      }))
  const both = (t: TestContext, { files = [], declared = [], page = {}, frame }: Told) =>
    check(t, (parts) => {
      for (const surface of ["real", "test"] as const) {
        parts[surface].rf2 = parts[surface].rf2.map((sample): Sample => {
          const [first] = sample.documents
          assert.ok(first)
          const none = { frame: own("/frame"), files: [], added: [] }
          const arrived = files.map((short) => ({
            ...kindOf(short),
            moduleTextSha256: moduleTextOf(short),
            ...{ received: 1, ...SIZE },
          }))
          const said = [...askedBy(page), ...(frame ? askedBy(frame) : [])]
          // One that nobody ran was asked for by the page all the same.
          const others = arrived
            .map(({ address, from, sha256, textSha256 }) => ({ address, from, sha256, textSha256 }))
            .filter((file) => {
              const same = said.filter((asked) => isDeepStrictEqual(asked.file, file))
              return file.from.length === 0 && same.length === 0
            })
            .map((file) => ({ way: [file.address], file, times: 1, ahead: 0 }))
          return {
            ...sample,
            external: [...sample.external, ...arrived],
            declared: [...sample.declared, ...declared],
            documents: [
              {
                ...first,
                files: [...first.files, ...(page.files ?? [])],
                asked: [...first.asked, ...askedBy(page), ...(page.asked ? [] : others)],
                added: page.added ?? [],
              },
              ...(frame ? [{ ...none, ...frame, asked: askedBy(frame) }] : []),
            ],
          }
        })
      }
    }).problems
  const DATA = "data:text/javascript,1"

  it("refuse a tag without a run of its own, which no sample says to be missing", (t) => {
    const [classic, module] = [tag(5, "classic", "/a.js#x"), tag(5, "module", "/a.js#x")]
    const good: [string, Told][] = [
      [
        "a classic one",
        { files: ["/a.js"], declared: [classic], page: { files: [ran("/a.js", "/a.js#x", 1)] } },
      ],
      [
        "a module",
        { files: ["/a.js"], declared: [module], page: { files: [ran("/a.js", "/a.js#x", 0, 1)] } },
      ],
      [
        "an empty fragment, and none",
        {
          files: ["/a.js"],
          declared: [tag(5, "classic", "/a.js#"), tag(6, "classic", "/a.js")],
          page: { files: [ran("/a.js", "/a.js#", 1), ran("/a.js", "/a.js", 1)] },
        },
      ],
      [
        "a classic one twice",
        {
          files: ["/a.js"],
          declared: [classic, { ...classic, position: 6 }],
          page: { files: [ran("/a.js", "/a.js#x", 2)] },
        },
      ],
      [
        "a classic one twice, each with a body of its own",
        {
          files: ["/a.js", "/a.js!"],
          declared: [classic, { ...classic, position: 6 }],
          page: {
            files: [ran("/a.js", "/a.js#x", 1), ran("/a.js", "/a.js#x", 1, 0, "8".repeat(64))],
          },
        },
      ],
      [
        "a module twice, which runs once",
        {
          files: ["/a.js"],
          declared: [module, { ...module, position: 6 }],
          page: { files: [ran("/a.js", "/a.js#x", 0, 1)] },
        },
      ],
      [
        "one of each",
        {
          files: ["/a.js"],
          declared: [classic, { ...module, position: 6 }],
          page: { files: [ran("/a.js", "/a.js#x", 1, 1)] },
        },
      ],
      [
        "code in the address",
        {
          declared: [tag(5, "classic", DATA), tag(6, "module", `${DATA}#x`)],
          page: { added: [code("classic", DATA), code("module", `${DATA}#x`)] },
        },
      ],
      [
        "a module that moved twice",
        {
          files: ["/b.js /c.js?k /a.js"],
          declared: [tag(5, "module", "/b.js#x")],
          page: {
            files: [ran("/b.js /c.js?k /a.js", "/a.js#z", 0, 1)],
            asked: [moved("/b.js /c.js?k /a.js", "/b.js#x /c.js?k#y /a.js#z")],
          },
        },
      ],
      [
        "a classic one that moved, and one that the browser had by then",
        {
          files: ["/b.js /a.js"],
          declared: [tag(5, "classic", "/b.js#x"), tag(6, "classic", "/b.js#y")],
          page: {
            files: [ran("/b.js /a.js", "/b.js#x", 1), ran("/b.js /a.js", "/b.js#y", 1)],
            asked: [moved("/b.js /a.js", "/b.js#x /a.js#x")],
          },
        },
      ],
      [
        "one that another script added too",
        { files: ["/a.js"], declared: [classic], page: { files: [ran("/a.js", "/a.js#x", 3)] } },
      ],
    ]
    for (const [name, values] of good) assert.deepEqual(both(t, values), [], name)

    const bad: [string, Told, number[]][] = [
      ["one that only arrived", { files: ["/a.js"], declared: [module] }, [5]],
      [
        "one that only a frame ran",
        { files: ["/a.js"], declared: [module], frame: { files: [ran("/a.js", "/a.js#x", 0, 1)] } },
        [5],
      ],
      [
        "a module that ran as a classic one",
        { files: ["/a.js"], declared: [module], page: { files: [ran("/a.js", "/a.js#x", 1)] } },
        [5],
      ],
      [
        "a classic one that ran as a module",
        { files: ["/a.js"], declared: [classic], page: { files: [ran("/a.js", "/a.js#x", 0, 1)] } },
        [5],
      ],
      [
        "two with a single run",
        {
          files: ["/a.js"],
          declared: [classic, { ...classic, position: 6 }],
          page: { files: [ran("/a.js", "/a.js#x", 1)] },
        },
        [6],
      ],
      ...["/a.js#y", "/a.js#", "/a.js"].map((address): [string, Told, number[]] => [
        `the run of ${address}`,
        { files: ["/a.js"], declared: [classic], page: { files: [ran("/a.js", address, 1)] } },
        [5],
      ]),
      [
        "code in another address",
        { declared: [tag(5, "classic", `${DATA}#x`)], page: { added: [code("classic", DATA)] } },
        [5],
      ],
      [
        "code that only a frame ran",
        { declared: [tag(5, "classic", DATA)], frame: { added: [code("classic", DATA)] } },
        [5],
      ],
      [
        "code twice with a single run",
        {
          declared: [tag(5, "classic", DATA), tag(6, "classic", DATA)],
          page: { added: [code("classic", DATA)] },
        },
        [6],
      ],
      [
        "one address and another that was sent there",
        {
          files: ["/a.js", "/b.js /a.js"],
          declared: [tag(5, "module", "/a.js"), tag(6, "module", "/b.js")],
          page: {
            files: [ran("/a.js", "/a.js", 0, 1)],
            // Only a frame went there by the other way.
            asked: [moved("/a.js", "/a.js")],
          },
          frame: { asked: [moved("/b.js /a.js", "/b.js /a.js")] },
        },
        [6],
      ],
      [
        "one that was sent there by another way",
        {
          files: ["/b.js /a.js"],
          declared: [tag(5, "module", "/b.js#y")],
          page: {
            files: [ran("/b.js /a.js", "/a.js#z", 0, 1)],
            asked: [moved("/b.js /a.js", "/b.js#x /a.js#z")],
          },
        },
        [5],
      ],
      [
        "code that ran in the other way",
        {
          declared: [tag(5, "classic", DATA), tag(6, "module", `${DATA}#x`)],
          page: { added: [code("module", DATA), code("classic", `${DATA}#x`)] },
        },
        [5, 6],
      ],
      ["what is no address", { declared: [tag(5, "module", "bare")] }, [5]],
    ]
    const { length } = goodParts(RUN).real.rf2
    for (const [name, values, positions] of bad) {
      const problems = both(t, values)
      assert.equal(problems.length, length * 2 * positions.length, `${name}: ${problems[0]}`)
      for (const problem of problems) {
        assert.match(
          problem,
          new RegExp(
            `^RF2 (?:real|test) home .*: script tag (?:${positions.join("|")}) \\((?:classic|module), [a-z]+ sha256:[0-9a-f]{64}\\) did not run in the page by its own address$`
          ),
          name
        )
      }
    }
  })

  it("count the runs of a tag however many they are", (t) => {
    const declared = [tag(5, "classic", "/a.js#x"), tag(6, "classic", "/a.js#x")]
    // More than a list can have, and more than a number tells one by one when two of them are together.
    for (const times of [2 ** 32, Number.MAX_SAFE_INTEGER]) {
      const files = [
        ran("/a.js", "/a.js#x", times),
        ran("/a.js", "/a.js#x", times, 0, "8".repeat(64)),
      ]
      const one = { files: ["/a.js"], declared, page: { files: files.slice(0, 1) } }
      assert.deepEqual(both(t, one), [])
      assert.deepEqual(both(t, { files: ["/a.js", "/a.js!"], declared, page: { files } }), [])
      // None of them is of another tag.
      const other = both(t, { ...one, declared: [...declared, tag(7, "classic", "/a.js#y")] })
      assert.equal(other.length, goodParts(RUN).real.rf2.length * 2)
      for (const problem of other) {
        assert.match(problem, /: script tag 7 .* did not run in the page by its own address$/)
        assert.ok(!problem.includes(String(times)))
      }
    }
  })

  it("take what the browser had only for what it received before", (t) => {
    // Once, it is all that is left of the budget.
    const codes = { textSha256: SHA, moduleTextSha256: SHA }
    const [sample] = goodParts(RUN).real.rf2
    assert.ok(sample)
    const left = RF2_BUDGETS.home - gzipTotal(sample)
    const size = { bytes: 200_000, gzip: left, sha256: SHA, ...codes }
    const came = { address: told("/a.js"), from: [], received: 1, ...size }
    const kept = { ...came, from: [told("/b.js")], received: 0 }
    const cached = (second: object, first: object = came, ways: Page["asked"] = []) =>
      check(t, (parts) => {
        for (const surface of ["real", "test"] as const) {
          parts[surface].rf2 = parts[surface].rf2.map((sample) => ({
            ...sample,
            external: [...sample.external, first, { ...kept, ...second }] as Sample["external"],
            documents: sample.documents.map((document) => ({
              ...document,
              asked: [...document.asked, moved("/a.js", "/a.js"), ...ways],
            })),
          }))
        }
      }).problems
    // Also by another way, and it costs nothing more.
    assert.deepEqual(cached({}), [])
    const twice = cached({ received: 1 }, came, [moved("/b.js /a.js", "/b.js /a.js")])
    assert.match(twice[0] ?? "", /bytes of JavaScript, above the budget/)
    for (const [name, change, first] of [
      ["another kind of address", { address: { ...came.address, kind: "foreign" } }, came],
      ["another address", { address: told("/z.js") }, came],
      ["another body", { sha256: OTHER_SHA }, came],
      ["another text of the same body", { textSha256: OTHER_SHA }, came],
      ["another code of a module in the same body", { moduleTextSha256: OTHER_SHA }, came],
      ["another size", { bytes: size.bytes - 1 }, came],
      ["another compressed size", { gzip: size.gzip - 1 }, came],
      ["nothing received", {}, { ...came, from: [told("/c.js")], received: 0 }],
    ] as const) {
      const problems = cached(change, first)
      for (const index of [0, 1]) {
        assert.match(problems[index] ?? "", /has a sample that is not one/, name)
      }
    }
  })

  it("refuse a run that may have come by more than one way", (t) => {
    const chain = "/b.js /a.js"
    const [x, y] = [moved(chain, "/b.js#x /a.js#z"), moved(chain, "/b.js#y /a.js#z")]
    const run = ran(chain, "/a.js#z", 0, 1)
    const long = "/b.js /c.js /a.js"
    const [one, two] = [moved(long, "/b.js /c.js#1 /a.js"), moved(long, "/b.js /c.js#2 /a.js")]
    const other = "8".repeat(64)
    for (const [name, values] of [
      ["one way", { files: [chain], page: { files: [run], asked: [x] } }],
      ["one way twice", { files: [chain], page: { files: [run], asked: [{ ...x, times: 2 }] } }],
      [
        "another document",
        { files: [chain], page: { files: [run], asked: [x] }, frame: { files: [run], asked: [y] } },
      ],
      [
        "another body",
        {
          files: [chain, `${chain}!`],
          page: { files: [run], asked: [x, moved(chain, "/b.js#y /a.js#z", 1, other)] },
        },
      ],
      [
        "another end",
        {
          files: [chain],
          page: {
            files: [run, ran(chain, "/a.js#w", 0, 1)],
            asked: [x, moved(chain, "/b.js#y /a.js#w")],
          },
        },
      ],
      [
        "a classic run for each way",
        { files: [long], page: { files: [ran(long, "/b.js", 2)], asked: [one, two] } },
      ],
    ] as [string, Told][]) {
      assert.deepEqual(both(t, values), [], name)
    }
    for (const [name, values] of [
      ["two starts", { files: [chain], page: { files: [run], asked: [x, y] } }],
      ["two starts in a frame", { files: [chain], frame: { files: [run], asked: [x, y] } }],
      [
        "two ways between the same ends",
        {
          files: [long],
          page: { files: [ran(long, "/a.js", 0, 1)], asked: [one, two] },
        },
      ],
      [
        "a classic run for two ways",
        { files: [long], page: { files: [ran(long, "/b.js", 1)], asked: [one, two] } },
      ],
      [
        "three classic runs for two ways",
        { files: [long], page: { files: [ran(long, "/b.js", 3)], asked: [one, two] } },
      ],
      [
        "a classic run that no tag and no way tells",
        { files: [chain], page: { files: [ran(chain, "/b.js#w", 1)], asked: [x] } },
      ],
      [
        "a module that ran twice",
        { files: ["/a.js"], page: { files: [ran("/a.js", "/a.js#z", 0, 2)] } },
      ],
      [
        "the same end, straight and by a way",
        {
          files: ["/a.js", chain],
          page: {
            files: [ran("/a.js", "/a.js#z", 0, 1), run],
            asked: [moved("/a.js", "/a.js#z"), x],
          },
        },
      ],
    ] as [string, Told][]) {
      const problems = both(t, values)
      assert.ok(problems.length >= goodParts(RUN).real.rf2.length * 2, `${name}: ${problems[0]}`)
      for (const problem of problems) {
        assert.match(
          problem,
          /^RF2 (?:real|test) home .*: the way of a run \((?:own|foreign) sha256:[0-9a-f]{64}\) is not known for certain$/,
          name
        )
      }
    }
  })

  it("look for every way that may explain a run before the one that the run says", (t) => {
    const [a, b, end] = ["/a.js /end.js", "/b.js /end.js", "/end.js"]
    const [byA, byB] = [moved(a, a), moved(b, b)]
    const straight = moved(end, end)
    const ready = (short: string) => moved(short, short, 0, SHA, 1)
    const module = (short: string) => ran(short, "/end.js", 0, 1)
    const [one, two] = ["/a.js /m.js /end.js", "/a.js /n.js /end.js"]
    const [toC, toD] = ["/a.js /c.js", "/a.js /d.js"]
    const all = (...shorts: string[]) => shorts.map((short) => moved(short, short))
    const good: [string, Told][] = [
      // Each document has a single way, and the other one is of another document.
      [
        "a way for each frame",
        {
          files: [a, b],
          page: { files: [module(a)], asked: [byA] },
          frame: { files: [module(b)], asked: [byB] },
        },
      ],
      [
        "straight in the page, and by a way in a frame",
        {
          files: [end, a],
          page: { files: [module(end)], asked: [straight] },
          frame: { files: [module(a)], asked: [byA] },
        },
      ],
      [
        "by a way in the page, and only made ready in a frame",
        {
          files: [a, b],
          page: { files: [module(a)], asked: [byA] },
          frame: { asked: [ready(b)] },
        },
      ],
      [
        "classic scripts that end in the same file",
        {
          files: [end, a, b],
          page: {
            files: [ran(end, "/end.js", 1), ran(a, "/a.js", 1), ran(b, "/b.js", 2)],
            asked: [straight, byA, moved(b, b, 2)],
          },
        },
      ],
      [
        "ways to other bodies",
        {
          files: [a, `${b}!`],
          page: { files: [module(a)], asked: [byA, moved(b, b, 1, "8".repeat(64))] },
        },
      ],
      // Nothing else arrived that could be it, so it does not matter that it was asked for more or less.
      [
        "one that the browser had by then",
        {
          files: [end],
          page: { files: [ran(end, "/end.js", 3)], asked: [straight] },
          frame: { files: [module(end)], asked: [] },
        },
      ],
      [
        "one that was made ready before",
        { files: [a], page: { files: [module(a)], asked: [moved(a, a, 1, SHA, 1)] } },
      ],
    ]
    for (const [name, values] of good) assert.deepEqual(both(t, values), [], name)

    const bad: [string, Told][] = [
      // Whichever of them the run says.
      ...[a, b].map((short): [string, Told] => [
        `two ways, by ${short}`,
        { files: [a, b], page: { files: [module(short)], asked: [byA, byB] } },
      ]),
      ...[a, b].map((short): [string, Told] => [
        `two ways in a frame, by ${short}`,
        { files: [a, b], frame: { files: [module(short)], asked: [byA, byB] } },
      ]),
      ...[a, end].map((short): [string, Told] => [
        `straight and by a way, by ${short}`,
        { files: [a, end], page: { files: [module(short)], asked: [byA, straight] } },
      ]),
      ...[one, two].flatMap((short): [string, Told][] => [
        [
          `a module by another step, ${short}`,
          { files: [one, two], page: { files: [module(short)], asked: all(one, two) } },
        ],
        [
          `a classic script by another step, ${short}`,
          { files: [one, two], page: { files: [ran(short, "/a.js", 1)], asked: all(one, two) } },
        ],
      ]),
      ...[toC, toD].map((short): [string, Told] => [
        `a classic script to another end, ${short}`,
        { files: [toC, toD], page: { files: [ran(short, "/a.js", 1)], asked: all(toC, toD) } },
      ]),
      [
        "two ways, one of them only made ready",
        { files: [a, b], page: { files: [module(a)], asked: [byA, ready(b)] } },
      ],
      [
        "a single way that was only made ready, with another one in a frame",
        { files: [a, b], page: { files: [module(a)], asked: [ready(a)] }, frame: { asked: [byB] } },
      ],
      [
        "no request of its own, with two that could be it",
        {
          files: [a, end],
          page: { files: [module(end)], asked: [] },
          frame: { asked: [byA, straight] },
        },
      ],
      [
        "more requests than runs, with another way in a frame",
        {
          files: [a, b],
          page: { files: [module(a)], asked: [moved(a, a, 2)] },
          frame: { asked: [byB] },
        },
      ],
      [
        "fewer requests than runs, with another end in a frame",
        {
          files: [toC, toD],
          page: { files: [ran(toC, "/a.js", 2)], asked: all(toC) },
          frame: { asked: all(toD) },
        },
      ],
      [
        "two classic runs to two ends",
        { files: [toC, toD], page: { files: [ran(toC, "/a.js", 2)], asked: all(toC, toD) } },
      ],
      [
        "a classic run for two ways, one of them only made ready",
        {
          files: [a],
          page: {
            files: [ran(a, "/a.js", 1)],
            asked: [moved(a, "/a.js /end.js#1"), moved(a, "/a.js /end.js#2", 0, SHA, 1)],
          },
        },
      ],
      // It went there by a single way, and it is not the one that the run says.
      [
        "another file than the one that it asked for",
        {
          files: [a, end],
          page: { files: [module(end)], asked: [byA] },
          frame: { asked: [straight] },
        },
      ],
      // The tags of the page say nothing of a frame.
      [
        "a start in a frame that only a tag of the page has",
        {
          files: [a],
          declared: [tag(5, "classic", "/a.js#x")],
          page: { files: [ran(a, "/a.js#x", 1)], asked: [moved(a, "/a.js#x /end.js")] },
          frame: { files: [ran(a, "/a.js#x", 1)], asked: [byA] },
        },
      ],
      // The same request could be of the module or of the classic script.
      [
        "a module and a classic script for one request",
        {
          files: [a, b],
          page: { files: [ran(a, "/a.js", 1), module(a)], asked: [byA] },
          frame: { asked: [byB] },
        },
      ],
    ]
    for (const [name, values] of bad) {
      const problems = both(t, values)
      assert.ok(problems.length >= goodParts(RUN).real.rf2.length * 2, `${name}: ${problems[0]}`)
      for (const problem of problems) {
        assert.match(
          problem,
          /: the way of a run \(own sha256:[0-9a-f]{64}\) is not known for certain$/
        )
      }
    }
    // Somebody asked for whatever arrived, also straight, and each request is of something that arrived.
    for (const [name, asked] of [
      ["nobody", []],
      ["another file", [moved("/z.js", "/z.js")]],
      ["no request", [straight, moved(end, "/end.js#x", 0)]],
      ["the same twice", [straight, straight]],
      ["another address", [{ ...straight, way: [told("/a.js")] }]],
      ["no address", [{ ...straight, way: [] }]],
      ...[-1, 0.5, "1", null, undefined].map(
        (ahead) => ["a count", [{ ...straight, ahead }]] as const
      ),
    ] as [string, Page["asked"]][]) {
      const problems = both(t, { files: [end], page: { asked } })
      assert.match(problems[0] ?? "", /has a sample that is not one/, name)
    }
    // The way of another document is not its own.
    const borrowed = both(t, {
      files: [a, b],
      page: { files: [module(b)], asked: [byA] },
      frame: { files: [module(b)], asked: [byB] },
    })
    assert.match(borrowed[0] ?? "", /has a sample that is not one/)
    const few = check(t, ({ real }) => {
      real.rf2 = real.rf2.map((sample) => ({
        ...sample,
        external: sample.external.map((entry) => ({ ...entry, received: 2 })),
      }))
    }).problems
    assert.match(few[0] ?? "", /has a sample that is not one/)
  })

  it("take every file with the code that ran for one that could be it, whatever its bytes are", (t) => {
    const [a, b, end] = ["/a.js /end.js", "/b.js /end.js", "/end.js"]
    const module = (short: string) => ran(short, "/end.js", 0, 1)
    const asked = (short: string, times = 1, ahead = 0) =>
      moved(short, short.replace(/[!~?]$/, ""), times, SHA, ahead)
    const ready = (short: string) => asked(short, 0, 1)
    // No tag says anything here, and neither does the collector, so only the doubt can refuse them.
    const marked = [a, `${b}~`]
    // The same bytes, with another charset in the first one, in the second one and in both.
    const encoded = [
      [`${a}?`, b],
      [a, `${b}?`],
      [`${a}?`, `${b}?`],
    ] as const
    const unknown: [string, Told][] = [
      ...marked.map((short): [string, Told] => [
        `one that was only made ready, by ${short}`,
        { files: marked, page: { files: [module(short)], asked: [asked(a), ready(`${b}~`)] } },
      ]),
      ...marked.map((short): [string, Told] => [
        `two ways in a frame, by ${short}`,
        {
          files: marked,
          frame: { files: [module(short)], asked: marked.map((one) => asked(one)) },
        },
      ]),
      ...encoded.flatMap(([first, second]) =>
        [first, second].flatMap((short): [string, Told][] =>
          [asked(first), ready(first)].map((one) => [
            `a charset, ${first} and ${second}, by ${short}, made ready ${one.ahead} times`,
            {
              files: [first, second],
              page: { files: [module(short)], asked: [one, asked(second)] },
            },
          ])
        )
      ),
      ...[end, `${end}~`].map((short): [string, Told] => [
        `two bodies of one address, by ${short}`,
        {
          files: [end, `${end}~`],
          page: { files: [module(short)], asked: [asked(end), asked(`${end}~`)] },
        },
      ]),
    ]
    for (const [name, values] of unknown) {
      const problems = both(t, values)
      assert.equal(problems.length, goodParts(RUN).real.rf2.length * 2, `${name}: ${problems[0]}`)
      for (const problem of problems) {
        assert.match(
          problem,
          /: the way of a run \(own sha256:[0-9a-f]{64}\) is not known for certain$/
        )
      }
    }
    for (const [name, values] of [
      [
        "another code",
        { files: [a, `${b}!`], page: { files: [module(a)], asked: [asked(a), ready(`${b}!`)] } },
      ],
      [
        "classic scripts with a charset each",
        {
          files: ["/a.js /c.js", "/a.js /d.js?"],
          page: {
            files: [ran("/a.js /c.js", "/a.js", 1), ran("/a.js /d.js?", "/a.js", 1)],
            asked: [asked("/a.js /c.js"), asked("/a.js /d.js?")],
          },
        },
      ],
      [
        "a module and a classic script that read one file in two ways",
        {
          files: [`${end}?`],
          page: {
            files: [module(`${end}?`), ran(`${end}?`, "/end.js", 1)],
            asked: [asked(`${end}?`, 2)],
          },
        },
      ],
      [
        "the same bytes read in two ways, each in its document",
        {
          files: [end, `${end}?`],
          page: { files: [module(end)], asked: [asked(end)] },
          frame: { files: [module(`${end}?`)], asked: [asked(`${end}?`)] },
        },
      ],
      [
        "each way in its document",
        {
          files: marked,
          page: { files: [module(a)], asked: [asked(a)] },
          frame: { files: [module(`${b}~`)], asked: [asked(`${b}~`)] },
        },
      ],
      [
        "a file with a mark, alone",
        { files: [`${b}~`], page: { files: [module(`${b}~`)], asked: [asked(`${b}~`)] } },
      ],
    ] as [string, Told][]) {
      assert.deepEqual(both(t, values), [], name)
    }
  })

  it("refuse a run whose code is not the one of the file that it says", (t) => {
    // The bytes of the first one are read in two ways, and each mode has its own code.
    const files = ["/a.js?", "/b.js"]
    const [module, classic, plain] = [
      ran("/a.js?", "/a.js", 0, 1),
      ran("/a.js?", "/a.js", 1),
      ran("/b.js", "/b.js", 1),
    ]
    const page = {
      files: [module, classic, plain],
      asked: [moved("/a.js?", "/a.js", 2), moved("/b.js", "/b.js")],
    }
    assert.notEqual(module.textSha256, classic.textSha256)
    assert.deepEqual(both(t, { files, page }), [])
    // Each code that came needs its own requests, and the ones of the other do not count for it.
    const asked = [moved("/a.js?", "/a.js", 2)]
    const unasked = both(t, { files: ["/a.js", "/a.js?"], page: { files: [module], asked } })
    assert.match(unasked[0] ?? "", /has a sample that is not one/)
    for (const [name, wrong] of [
      ["what a classic script reads, in a module", [{ ...module, textSha256: OTHER_SHA }]],
      ["what a module reads, in a classic script", [{ ...classic, textSha256: SHA }]],
      ["one code for both of them", [{ ...module, classic: 1 }]],
      ["of none", [{ ...module, textSha256: "9".repeat(64) }]],
      ["absent", [{ ...module, textSha256: undefined }]],
      ["not a digest", [{ ...module, textSha256: "x" }]],
      ["told twice", [module, module]],
      ["of a file that did not come", [{ ...module, file: fileOf("/a.js", "9".repeat(64), SHA) }]],
    ] as [string, Page["files"]][]) {
      const problems = both(t, { files, page: { ...page, files: [...wrong, plain] } })
      assert.match(problems[0] ?? "", /has a sample that is not one/, name)
    }
  })

  it("refuse a size that gzip cannot give or that is not always the same, with its hashes made again", (t) => {
    /** The size of one script of each sample, as the job would have written and published it. */
    const withGzip = (
      key: "external" | "inline",
      gzipOf: (gzip: number, id: string) => number
    ): string[] =>
      check(t, (parts) => {
        for (const surface of ["real", "test"] as const) {
          parts[surface].rf2 = parts[surface].rf2.map((sample) => ({
            ...sample,
            [key]: sample[key].map((one) => ({ ...one, gzip: gzipOf(one.gzip, sample.id) })),
          }))
        }
      }).problems
    const states = goodParts(RUN).real.rf2.length
    for (const key of ["external", "inline"] as const) {
      assert.deepEqual(
        withGzip(key, (gzip) => gzip),
        []
      )
      for (const gzip of [0, 3, 20]) {
        const problems = withGzip(key, () => gzip)
        // Each job published the hash of what it wrote, so only the size is wrong.
        for (const [index, surface] of ["real", "test"].entries()) {
          assert.equal(
            problems[index],
            `measurement of the ${surface} pages has a sample that is not one`,
            `${key} ${gzip}`
          )
        }
      }
      // Sizes that gzip could give, and that are not the same everywhere.
      const again =
        /^RF2: the same bytes \(sha256:[0-9a-f]{64}\) have 2 pairs of sizes, so both images /
      const between = withGzip(key, (gzip, id) => (id.startsWith("test") ? gzip - 1 : gzip))
      assert.equal(between.filter((problem) => again.test(problem)).length, 1)
      assert.equal(
        between.filter((problem) => / only in the (?:real|test) image$/.test(problem)).length,
        states * 2
      )
      const [problem, ...more] = withGzip(key, (gzip, id) =>
        id.includes("dark") ? gzip - 1 : gzip
      )
      assert.match(problem ?? "", again)
      assert.deepEqual(more, [])
      // The limit of this job, which never has the bytes: one that is wrong everywhere in the same way.
      assert.deepEqual(
        withGzip(key, (gzip) => gzip - 1),
        []
      )
    }
  })

  it("take the budget of a page to its last byte, and not one more", (t) => {
    const [first] = goodParts(RUN).real.rf2
    assert.ok(first)
    const left = RF2_BUDGETS.home - gzipTotal(first)
    const withLast = (gzip: number) =>
      check(t, (parts) => {
        for (const surface of ["real", "test"] as const) {
          parts[surface].rf2 = parts[surface].rf2.map((sample) => ({
            ...sample,
            inline: [
              ...sample.inline,
              { position: 9, type: "classic", runs: 1, bytes: 300_000, gzip, sha256: SHA },
            ],
          }))
        }
      }).problems
    assert.deepEqual(withLast(left), [])
    const over = withLast(left + 1)
    assert.equal(over.length, goodParts(RUN).real.rf2.length * 2)
    for (const problem of over) {
      assert.match(problem, /: 105625 bytes of JavaScript, above the budget of 105624$/)
    }
  })

  it("do not let a page above the budget pass by a size that gzip cannot give", (t) => {
    const [first] = goodParts(RUN).real.rf2
    assert.ok(first)
    const small = measured("a".repeat(3_096))
    // A copy of 257 bytes takes more than the shortest one, and with it another octet.
    const single = measured("a".repeat(258))
    // No letter comes twice, so there is nothing to copy: its 95 letters take 78 bytes or more in any gzip,
    // far above the floor for so many.
    const various = measured(String.fromCharCode(...Array.from({ length: 95 }, (_, at) => 32 + at)))
    const withOne = (one: typeof small, key: "external" | "inline", gzip = one.gzip) =>
      check(t, (parts) => {
        // With its true size, every page of both images has one byte too many.
        const rest = RF2_BUDGETS.home + 1 - gzipTotal(first) - one.gzip
        const codes = { textSha256: one.sha256, moduleTextSha256: one.sha256 }
        const address = told("/one.js")
        for (const surface of ["real", "test"] as const) {
          parts[surface].rf2 = parts[surface].rf2.map((sample) => {
            const large = { bytes: 300_000, gzip: rest, sha256: SHA }
            const inline = [
              ...sample.inline,
              { position: 9, type: "classic", runs: 1, ...large } as const,
            ]
            if (key === "inline") {
              const last = { position: 10, type: "classic", runs: 1, ...one, gzip } as const
              return { ...sample, inline: [...inline, last] }
            }
            const file = { address, from: [], received: 1, ...one, ...codes, gzip }
            return {
              ...sample,
              inline,
              external: [...sample.external, file] as Sample["external"],
              documents: sample.documents.map((document) => ({
                ...document,
                asked: [
                  ...document.asked,
                  {
                    way: [address],
                    file: { address, from: [], sha256: one.sha256, textSha256: one.sha256 },
                    ...{ times: 1, ahead: 0 },
                  },
                ],
              })),
            }
          })
        }
      }).problems
    const pages = goodParts(RUN).real.rf2.length * 2
    for (const key of ["external", "inline"] as const) {
      for (const one of [small, single, various]) {
        const honest = withOne(one, key)
        assert.equal(honest.length, pages, key)
        for (const problem of honest) assert.match(problem, /: 105625 bytes of JavaScript, above /)
      }
      for (const [one, gzip] of [
        ...[21, 26, 34].map((size) => [small, size] as const),
        [single, 22] as const,
      ]) {
        assert.deepEqual(
          withOne(one, key, gzip).slice(0, 2),
          ["real", "test"].map(
            (surface) => `measurement of the ${surface} pages has a sample that is not one`
          ),
          `${key} ${one.bytes} ${gzip}`
        )
      }
      // The limit of this job again: a wrong size that is not below the floor, the same everywhere.
      assert.deepEqual(withOne(various, key, various.gzip - 1), [])
    }
  })

  it("refuse an address that its own file or its own place contradicts", (t) => {
    const direct = ran("/a.js", "/a.js#x", 1)
    const chain = "/b.js /c.js?k /a.js"
    const way = moved(chain, "/b.js#x /c.js?k#y /a.js#z")
    const run = ran(chain, "/a.js#z", 0, 1)
    const more = { files: ["/a.js"], page: { files: [direct] } }
    assert.deepEqual(both(t, more), [])
    assert.deepEqual(both(t, { files: [chain], page: { files: [run], asked: [way] } }), [])
    const at = (value: object) =>
      ({ ...direct, address: { ...direct.address, ...value } }) as typeof direct
    const by = (address: string) => ({ ...direct, address: told(address) })
    const [start, middle, end] = way.way
    assert.ok(start && middle && end)
    const { kind, sha256 } = direct.address
    const without = { kind, sha256 }
    const bad: [string, Told][] = [
      // The address of another file, of another query and of another server.
      ...["/z.js#x", "/z.js", "/a.js?k#x", "http://other/a.js#x"].map((address): [string, Told] => [
        address,
        { files: ["/a.js"], page: { files: [by(address)] } },
      ]),
      [
        "a module of another file",
        { files: ["/a.js"], page: { files: [ran("/a.js", "/z.js#x", 0, 1)] } },
      ],
      [
        "nothing of the network",
        { files: ["/a.js"], page: { files: [{ ...direct, address: without }] } },
      ],
      ...[SHA, direct.address.sha256, "x", null, 1].map((transport): [string, Told] => [
        `another address on the network: ${transport}`,
        { files: ["/a.js"], page: { files: [at({ transport })] } },
      ]),
      [
        "a fragment that is told apart",
        { files: ["/a.js"], page: { files: [at({ fragment: SHA })] } },
      ],
      ...[
        [end, middle, start],
        [middle, start, end],
        [start, told("/c.js#y"), end],
        [start, told("http://other/c.js?k#y"), end],
      ].map((addresses): [string, Told] => [
        "steps that are not the ones of the file",
        { files: [chain], page: { files: [run], asked: [{ ...way, way: addresses }] } },
      ]),
      [
        "a classic run where its file ended",
        { files: [chain], page: { files: [ran(chain, "/a.js#z", 1)], asked: [way] } },
      ],
      [
        "a module where its file began",
        { files: [chain], page: { files: [ran(chain, "/b.js#x", 0, 1)], asked: [way] } },
      ],
      [
        "a tag that says another one for the same address",
        {
          ...more,
          declared: [
            { ...tag(5, "classic", "/a.js#x"), address: { ...direct.address, transport: SHA } },
          ],
        } as Told,
      ],
      [
        "a tag of code with one",
        {
          declared: [{ ...tag(5, "classic", DATA), address: { ...told(DATA), transport: SHA } }],
        } as Told,
      ],
      ...[0, 1].map((position): [string, Told] => [
        `a place twice: ${position}`,
        { ...more, declared: [tag(position, "classic", "/a.js#x")] },
      ]),
      [
        "a place of two tags",
        {
          files: ["/a.js"],
          declared: [tag(5, "classic", "/a.js#x"), tag(5, "classic", "/a.js#x")],
          page: { files: [ran("/a.js", "/a.js#x", 2)] },
        },
      ],
    ]
    for (const [name, values] of bad) {
      assert.match(both(t, values)[0] ?? "", /has a sample that is not one/, name)
    }
    // A data block has a place too.
    const placed = (position: number) =>
      check(t, ({ real }) => {
        real.rf2 = real.rf2.map((sample) => ({
          ...sample,
          inert: [{ position, type: "importmap", runs: 0, ...SIZE, sha256: SHA }],
        }))
      }).problems
    assert.deepEqual(placed(2), [])
    for (const position of [0, 1]) {
      assert.match(placed(position)[0] ?? "", /has a sample that is not one/)
    }
    // What arrives has no fragment, and the form of before is not read.
    const old = check(t, ({ real }) => {
      real.version = 9 as typeof real.version
    })
    assert.match(old.problems[0] ?? "", /is not a measurement/)
    const arrived = check(t, ({ real }) => {
      real.rf2 = real.rf2.map((sample) => ({
        ...sample,
        external: [
          ...sample.external,
          {
            ...{ ...fileOf("/a.js"), moduleTextSha256: SHA, address: told("/a.js#x") },
            ...{ received: 1, ...SIZE },
          },
        ],
      }))
    })
    assert.match(arrived.problems[0] ?? "", /has a sample that is not one/)
  })

  it("takes who made them from the run and from the checkout", () => {
    const git = (revision: string) =>
      execFileSync("git", ["rev-parse", revision], { cwd: ROOT, encoding: "utf8" }).trim()
    const env = {
      GITHUB_REPOSITORY: "owner/project",
      GITHUB_RUN_ID: "42",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_SHA: git("HEAD"),
    }
    assert.deepEqual(readProducer(env), {
      repository: "owner/project",
      runId: "42",
      attempt: 2,
      commit: git("HEAD"),
      tree: git("HEAD^{tree}"),
    })
    for (const change of [
      { GITHUB_REPOSITORY: "" },
      { GITHUB_RUN_ID: "x" },
      { GITHUB_RUN_ATTEMPT: undefined },
      { GITHUB_RUN_ATTEMPT: "0" },
      { GITHUB_SHA: "a".repeat(40) },
    ]) {
      assert.throws(() => readProducer({ ...env, ...change }), JSON.stringify(change))
    }
  })

  it("needs no installed package, as in the last job", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-measurement-bare-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    for (const path of [
      "apps/web/measure",
      "apps/web/src",
      "apps/web/content",
      "apps/web/seo",
      "apps/web/test/content",
      "apps/web/test/seo",
      "scripts",
    ]) {
      cpSync(join(ROOT, path), join(directory, path), { recursive: true })
    }
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        "-e",
        'import("./scripts/measurement.mts").then((m) => console.log(typeof m.verifyMeasurements))',
      ],
      { cwd: directory, encoding: "utf8" }
    )
    assert.equal(status, 0, stderr)
    assert.equal(stdout, "function\n")
  })
})
