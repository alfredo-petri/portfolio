// What the files of the measurements say of the texts of the pages, from the producer to the last job.
// No process is started here, and every text is invented.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import type { Surface } from "../apps/web/measure/plan.ts"
import { goodParts, handOver } from "./measurement-fixture.mts"
import {
  type MeasurementPart,
  type Producer,
  SURFACES,
  verifyMeasurements,
} from "./measurement.mts"
import { sha256Digest } from "./release-descriptor.mts"
import { seoDigestsOf } from "../apps/web/src/site/seo-origin.ts"

const SECRET = "SENTINEL-83d5b7"
const RUN: Producer = {
  repository: "owner/project",
  runId: "42",
  attempt: 1,
  commit: "a".repeat(40),
  tree: "b".repeat(40),
}
const homeOf = (source: string) => ({
  heading: `${SECRET} ${source} heading`,
  title: `${SECRET} ${source} title`,
  description: `${SECRET} ${source} description`,
})
/** The ones of the site, which the static pages and the real image have. */
const TEXTS = homeOf("site")

const JOBS = { static: "static", real: "images", test: "test-image" } as const

type Parts = Record<Surface, MeasurementPart>
type Page = NonNullable<MeasurementPart["rf1"][number]["page"]>

/** One of the two contents, in the form of the site. Which one it is of shows in its texts. */
const contentOf = (source: string) => ({
  profile: {
    en: { headline: `${SECRET} ${source} headline`, introduction: `${SECRET} ${source} text` },
    "pt-BR": null,
  },
  experience: [],
  projects: [],
  site: {
    channels: { en: null, "pt-BR": null },
    blogInNavigation: { en: false, "pt-BR": false },
    privacyNotice: { en: null, "pt-BR": null },
  },
})
/** The two languages of a content, which may have the same texts. */
const seoOf = (source: string) => ({
  en: { locale: "en", home: homeOf(source) },
  "pt-BR": { locale: "pt-BR", home: homeOf(source) },
})
const TEST_SEO = seoOf("test")
/** Everything that the plan reads. Nothing comes from the checkout, whose content is of a person. */
const FILES: Record<string, Record<string, unknown>> = {
  content: contentOf("site"),
  "test/content": contentOf("test"),
  seo: seoOf("site"),
  "test/seo": TEST_SEO,
  "src/site": {
    "test-seo-digests": seoDigestsOf({
      en: JSON.stringify(TEST_SEO.en),
      "pt-BR": JSON.stringify(TEST_SEO["pt-BR"]),
    }),
  },
  "src/i18n/messages": { en: {}, "pt-BR": {} },
}

const appOf = (t: TestContext): string => {
  const app = mkdtempSync(join(tmpdir(), "portfolio-evidence-app-"))
  t.after(() => rmSync(app, { recursive: true, force: true }))
  for (const [folder, files] of Object.entries(FILES)) {
    mkdirSync(join(app, folder), { recursive: true })
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(join(app, folder, `${name}.json`), JSON.stringify(value))
    }
  }
  return app
}

/** The files with the hash that each job published of them, also when a test changes one. */
const verify = (
  t: TestContext,
  change: (parts: Parts) => void = () => {},
  rewrite?: { surface: Surface; text: (written: string) => string }
) => {
  const app = appOf(t)
  const directory = mkdtempSync(join(tmpdir(), "portfolio-evidence-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const parts = goodParts(RUN, app)
  change(parts)
  const needs = handOver(directory, parts)
  if (rewrite) {
    const { surface, text } = rewrite
    const publish = (name: Surface, edit: (written: string) => string) => {
      const path = join(directory, `${name}.json`)
      const before = readFileSync(path, "utf8")
      const after = edit(before)
      assert.notEqual(after, before)
      writeFileSync(path, after)
      const { outputs } = needs[JOBS[name]] ?? {}
      assert.ok(outputs)
      outputs["measurement-sha256"] = sha256Digest(after)
      return [sha256Digest(before), sha256Digest(after)] as const
    }
    const [old, own] = publish(surface, text)
    // The test image says with which measurement of the real one it was compared.
    if (surface === "real") publish("test", (written) => written.replace(old, own))
  }
  const written = SURFACES.map((surface) =>
    readFileSync(join(directory, `${surface}.json`), "utf8")
  )
  return { ...verifyMeasurements({ directory, needs, current: RUN, app }), written }
}

const withPage =
  (change: (page: Page) => object, key: "rf1" | "rf2" = "rf1") =>
  ({ real }: Parts): void => {
    const [sample] = real[key]
    assert.ok(sample?.page)
    Object.assign(sample, { page: { ...sample.page, ...change(sample.page) } })
  }

describe("texts of the pages in the measurements (CA-35, CA-40)", () => {
  it("are proven, and are neither in the files nor in the report", (t) => {
    const { problems, report, written } = verify(t)
    assert.deepEqual(problems, [])
    assert.match(report, /^# .*: approved/)
    assert.match(report, /## RF1: 18 samples/)
    // Only whether each one has them, so that a failure here does not write them either.
    const has = [...written, report].map((text) => text.includes(SECRET))
    assert.deepEqual(has, [false, false, false, false])
  })

  it("refuse the files of the version that had them, one of them or all", (t) => {
    for (const version of [12, undefined, null, "13", 14]) {
      for (const old of [...SURFACES.map((surface) => [surface]), SURFACES]) {
        const { problems } = verify(t, (parts) => {
          for (const surface of old) Object.assign(parts[surface], { version })
        })
        const refused = problems.filter((problem) => problem.endsWith("pages is not a measurement"))
        assert.deepEqual(
          refused,
          old.map((surface) => `measurement of the ${surface} pages is not a measurement`),
          `${String(version)} in ${old.join()}`
        )
      }
    }
  })

  it("refuse the right text in place of its proof, and repeat none of it", (t) => {
    for (const key of ["rf1", "rf2"] as const) {
      for (const change of [
        { title: TEXTS.title },
        { description: TEXTS.description },
        { headings: [TEXTS.heading] },
      ]) {
        const { problems, report } = verify(
          t,
          withPage(() => change, key)
        )
        const label = `${key} ${Object.keys(change).join()}`
        assert.equal(
          problems[0],
          "measurement of the real pages has a sample that is not one",
          label
        )
        assert.equal((problems.join() + report).includes(SECRET), false, label)
      }
    }
  })

  it("refuse the proof of the other content, also with the hash that its job published", (t) => {
    for (const key of ["rf1", "rf2"] as const) {
      for (const field of ["title", "description", "headings"] as const) {
        const { problems, report } = verify(t, (parts) => {
          const page = parts.test[key][0]?.page
          assert.ok(page)
          withPage(() => ({ [field]: page[field] }), key)(parts)
        })
        assert.equal(
          problems[0],
          "measurement of the real pages has a sample that is not one",
          `${key} ${field}`
        )
        assert.equal((problems.join() + report).includes(SECRET), false)
      }
    }
  })

  it("refuse the proof of another field, another digest and a field that is not there", (t) => {
    const changes: Record<string, (page: Page) => object> = {
      "the description as the title": ({ description }) => ({ title: description }),
      "the title as the heading": ({ title }) => ({ headings: [title] }),
      "another digest": () => ({ title: { sha256: "0".repeat(64) } }),
      "a digest alone": () => ({ title: "0".repeat(64) }),
      "one more field in the proof": ({ title }) => ({ title: { ...title, more: 1 } }),
      "no title": () => ({ title: undefined }),
      "no word of the body": () => ({ body: undefined }),
      "a body that was not read": () => ({ body: null }),
      "a body that the plan does not have": ({ title }) => ({ body: title }),
    }
    for (const [name, change] of Object.entries(changes)) {
      const { problems } = verify(t, withPage(change))
      assert.equal(problems[0], "measurement of the real pages has a sample that is not one", name)
    }
  })

  // What the last job judges is only the last one of them, and the file has the others too.
  const HOSTILE = JSON.stringify(`\u001b[31m${SECRET}\n::error::${SECRET}`)
  const before =
    (key: string, hidden: string) =>
    (written: string): string =>
      written.replace(key, () => `${hidden}, ${key}`)
  const HIDDEN: Record<string, (written: string) => string> = {
    "a text before its proof": before('"title":', `"title": ${JSON.stringify(TEXTS.title)}`),
    "a text under the same name with an escape": before(
      '"title":',
      String.raw`"\u0074itl\u0065": ${JSON.stringify(TEXTS.title)}`
    ),
    "a text inside a proof": (written) =>
      written.replace(/"title": \{\s*/, (start) => `${start}"sha256": "${SECRET}", `),
    "a hostile text": before('"description":', `"description": ${HOSTILE}`),
    "a hostile name in another page": before('"page":', `"page": { ${HOSTILE}: ${HOSTILE} }`),
    "other samples": before('"rf1":', `"rf1": [{ "page": { "title": "${SECRET}" } }]`),
    "the version of before": before('"version":', '"version": 12'),
  }

  it("refuse a file that has something under a repeated key, and repeat none of it", (t) => {
    for (const surface of SURFACES) {
      const told = Object.entries(HIDDEN).map(([name, text]) => {
        const { problems, report } = verify(t, undefined, { surface, text })
        return [name, problems[0] ?? "approved", (problems.join() + report).includes(SECRET)]
      })
      assert.deepEqual(
        told,
        Object.keys(HIDDEN).map((name) => [
          name,
          `measurement of the ${surface} pages has a repeated key`,
          false,
        ])
      )
    }
  })

  it("take the same keys in objects apart, however the file is written", (t) => {
    for (const surface of SURFACES) {
      const text = (written: string) => JSON.stringify(JSON.parse(written))
      assert.deepEqual(verify(t, undefined, { surface, text }).problems, [])
    }
  })

  it("say first that a file is not JSON, also when it repeats a key", (t) => {
    const cut = (written: string) =>
      before('"title":', `"title": "${SECRET}"`)(written).trimEnd().slice(0, -1)
    const { problems, report } = verify(t, undefined, { surface: "static", text: cut })
    assert.equal(problems[0], "measurement of the static pages is not JSON")
    assert.equal((problems.join() + report).includes(SECRET), false)
  })
})
