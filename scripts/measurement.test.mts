import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { OTHER } from "../apps/web/measure/evidence.ts"
import type { Surface } from "../apps/web/measure/plan.ts"
import { goodParts, handOver, own } from "./measurement-fixture.mts"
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
      ["no producer", ({ real }) => Object.assign(real, { producer: {} })],
      ["a server elsewhere", ({ real }) => Object.assign(real, { base: "https://example.com" })],
      ["an invalid digest", ({ real }) => Object.assign(real.subject, { webDigest: "latest" })],
      ["samples of the static pages", ({ real, static: own }) => real.rf1.push(...own.rf1)],
      ["a sample that is not one", ({ real }) => real.rf2.push(null as never)],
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
            const sha256 = "a".repeat(64)
            const size = { bytes: 9, gzip: 3, sha256 }
            const entry = {
              external: { address: own("/x.js"), from: [], received: 1, ...size },
              inline: { position: 1, runs: 1, type: "classic", ...size },
              inert: { position: 1, runs: 0, type: "application/json", ...size },
              added: { type: "classic", address: { kind: "none", sha256: null }, ...size },
            }[key]
            if (key === "added") {
              const documents = sample.documents.map((document) => ({
                ...document,
                added: [...document.added, { ...entry, ...values } as never],
              }))
              return { ...sample, documents }
            }
            return { ...sample, [key]: [...sample[key], { ...entry, ...values }] }
          })
        }
      }).problems
    // An empty script is a real one, and so is the first place of the document.
    for (const key of ["external", "inline", "inert", "added"] as const) {
      const place = key === "inline" || key === "inert" ? { position: 0 } : {}
      assert.deepEqual(change(key, { bytes: 0, gzip: 20, ...place }), [], key)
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
    const file = { address: own("/x.js"), from: [], sha256: "a".repeat(64) }
    for (const problems of [
      ...[-1, 0.5, "1", null, undefined, 0].map((module) => run({ module })),
      ...[file, { ...file, from: [file.address] }, null, {}].map((other) => run({ file: other })),
      ...[{ more: 1 }, { address: null }, { address: "/x.js" }].map(run),
      ...[1, null, {}, [], [null], [{ frame: null }]].map((all) => documents(() => all)),
      ...[null, [{}], [{ way: [file.address, file.address], file, times: 1 }]].map((moved) =>
        documents((all) => all.map((document) => ({ ...document, moved })))
      ),
      documents((all) => all.map(({ frame, files, added }) => ({ frame, files, added }))),
      documents((all) => [...all, ...all]),
      documents((all) => all.map((document) => ({ ...document, frame: own("/x") }))),
      documents((all) => all.map((document) => ({ ...document, name: "x" }))),
      documents((all) => [...all, { frame: own("/x"), files: [], moved: [], added: [] }]),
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
          // The runs are of the same file.
          documents: sample.documents.map((document) => ({
            ...document,
            files: document.files.map((run) => ({
              ...run,
              file: { ...run.file, address: (change.address ?? run.file.address) as never },
            })),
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
        ["url", "lang", "title", "description", "canonical", "theme", "build", "status"].map(
          (name) => [`page ${name}`, page({ [name]: secret })]
        )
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

  it("prove the RUM with the build of the checkout, or with the one of the images", (t) => {
    const local = check(t, ({ static: own }) => {
      own.rf1 = own.rf1.map((sample) => ({
        ...sample,
        page: sample.page && { ...sample.page, build: "0.4.2+local" },
      }))
      own.rum = own.rum.map((proof) => ({ ...proof, sent: 0, build: OTHER, route: OTHER }))
    })
    assert.equal(local.problems.length, 8)
    assert.match(
      local.problems[0] ?? "",
      /^RF1 static home en light run 1: the build is not the expected one$/
    )
    assert.match(local.problems.at(-1) ?? "", /^RUM static home pt-BR light: it did not start$/)
    const none = check(t, ({ static: own }) => (own.rum = []))
    assert.equal(none.problems.length, 2)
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
      ["en", "pt-BR"].map(
        (locale) =>
          `RUM real home ${locale} light: 2 requests are neither a read nor a message that its endpoint accepts`
      )
    )
    for (const refused of [undefined, null, -1, "0"]) {
      const { problems } = check(t, ({ real }) => {
        real.rum = real.rum.map((proof) => ({ ...proof, refused }) as never)
      })
      assert.match(problems[0] ?? "", /has a sample that is not one/)
    }
  })

  it("judge the samples again: a job cannot approve itself", (t) => {
    const slow = check(t, ({ static: own }) => {
      const [first] = own.rf1
      own.rf1[0] = { ...first, performance: 0.94 } as (typeof own.rf1)[number]
    })
    assert.deepEqual(slow.problems, [
      "RF1 static home en light run 1: performance is 0.94, below 0.95",
    ])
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
      "apps/web/test/content",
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
