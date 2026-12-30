// Measurements that pass, for the tests of the last job of the CI: the samples that the plan of a
// checkout asks for, each at its limit.
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

import { currentPlan } from "../apps/web/measure/current-plan.ts"
import { METHOD } from "../apps/web/measure/evidence.ts"
import { addressOf } from "../apps/web/measure/script-names.ts"
import { routeForPath } from "../apps/web/src/rum/contract.ts"
import type { PageState } from "../apps/web/measure/page-state.ts"
import { rumScenarios, RUNS, type Scenario, type Surface } from "../apps/web/measure/plan.ts"
import {
  type MeasurementPart,
  type Needs,
  type Producer,
  serializePart,
  staticBuild,
  type Subject,
} from "./measurement.mts"
import { sha256Digest } from "./release-descriptor.mts"

const BASES = {
  static: "http://127.0.0.1:4321",
  real: "https://127.0.0.1:8443",
  test: "https://127.0.0.1:9443",
} as const
/** What the collector would say of a body, with the sizes that it really has. */
export const measured = (text: string) => {
  const body = Buffer.from(text)
  const sha256 = createHash("sha256").update(body).digest("hex")
  return { bytes: body.byteLength, gzip: gzipSync(body).byteLength, sha256 }
}
const CLIENT = measured("the client")
/** A file whose code the browser reads as it came. */
const FILE = { sha256: CLIENT.sha256, textSha256: CLIENT.sha256 }
/** A file of the measured server, whatever its port. */
export const own = (path: string) => addressOf("http://own", `http://own${path}`)
const RUM = own(`/_astro/rum-client.${CLIENT.sha256.slice(0, 10)}.js`)
const digest = (fill: string) => `sha256:${fill.repeat(64)}`

const IMAGES = `1.2.3+${"d".repeat(40)}`

const pageOf = ({ surface, path, theme, expected }: Scenario, build: string): PageState => ({
  url: BASES[surface] + path,
  status: 200,
  redirects: 0,
  lang: expected.lang,
  title: expected.title,
  description: expected.description,
  canonical: expected.canonical,
  headings: [expected.heading],
  theme,
  islands: expected.islands.map((name) => ({ name, hydrated: true })),
  contentSource: expected.contentSource,
  build,
  rum: 1,
})

export type Handed = { parts: Record<Surface, MeasurementPart>; needs: Needs }

export const goodParts = (
  producer: Producer,
  app?: string,
  attempts: Partial<Record<Surface, number>> = {}
): Record<Surface, MeasurementPart> => {
  const plan = currentPlan(app)
  const buildOf = (surface: Surface) =>
    surface === "static" ? staticBuild(producer.commit) : IMAGES
  const part = (surface: Surface, subject: Subject): MeasurementPart => ({
    version: 12,
    subject,
    producer: { ...producer, attempt: attempts[surface] ?? producer.attempt },
    base: BASES[surface],
    environment: {
      Lighthouse: "12.8.2",
      Chromium: "161.0.0.0",
      Method: METHOD,
      Machine: "linux x64, 4 × AMD EPYC, 16 GiB, Node v26.15.1",
    },
    rf1: plan.rf1
      .filter((scenario) => scenario.surface === surface)
      .flatMap((scenario) =>
        Array.from({ length: RUNS }, (_, index) => ({
          id: scenario.id,
          run: index + 1,
          lighthouse: "12.8.2",
          browser: "HeadlessChrome/161.0.0.0",
          formFactor: "mobile",
          requestedUrl: BASES[surface] + scenario.path,
          finalUrl: BASES[surface] + scenario.path,
          error: null,
          performance: { score: 0.95, points: 9_500, weight: 100 },
          accessibility: { score: 0.95, points: 13_300, weight: 140 },
          cls: 0,
          page: pageOf(scenario, buildOf(surface)),
        }))
      ),
    rf2: plan.rf2
      .filter((scenario) => scenario.surface === surface)
      .map((scenario) => ({
        id: scenario.id,
        requestedUrl: BASES[surface] + scenario.path,
        external: [
          {
            address: RUM,
            from: [],
            received: 1,
            ...{ ...CLIENT, ...FILE, moduleTextSha256: CLIENT.sha256 },
          },
        ],
        inline: [{ position: 0, type: "classic", runs: 1, ...measured("the page") }],
        declared: [{ position: 1, type: "module", address: RUM }],
        documents: [
          {
            frame: null,
            files: [
              {
                address: RUM,
                file: { address: RUM, from: [], ...FILE },
                textSha256: CLIENT.sha256,
                classic: 0,
                module: 1,
              },
            ],
            asked: [
              {
                way: [RUM],
                file: { address: RUM, from: [], ...FILE },
                times: 1,
                ahead: 0,
              },
            ],
            added: [],
          },
        ],
        inert: [],
        missing: [],
        unmeasured: [],
        page: pageOf(scenario, buildOf(surface)),
      })),
    rum: rumScenarios(plan)
      .filter((scenario) => scenario.surface === surface)
      .map(({ id, path, theme, profile }) => ({
        id,
        requestedUrl: BASES[surface] + path,
        sent: 1,
        refused: 0,
        build: buildOf(surface),
        route: routeForPath(path),
        theme,
        profile,
      })),
  })
  return {
    static: part("static", { kind: "static" }),
    real: part("real", {
      kind: "real",
      descriptorSha256: digest("d"),
      build: IMAGES,
      webDigest: digest("e"),
    }),
    test: part("test", {
      kind: "test",
      descriptorSha256: digest("d"),
      build: IMAGES,
      imageId: digest("f"),
      transferSha256: digest("c"),
      // Written by handOver, from the file of the real image.
      realSha256: digest("0"),
    }),
  }
}

// Writes the files as the last job receives them and says of each job what it published.
export const handOver = (directory: string, parts: Record<Surface, MeasurementPart>): Needs => {
  mkdirSync(directory, { recursive: true })
  const write = (surface: Surface, part: MeasurementPart) => {
    const text = serializePart(part)
    writeFileSync(join(directory, `${surface}.json`), text)
    return {
      result: "success",
      outputs: {
        "measurement-sha256": sha256Digest(text),
        attempt: String(part.producer.attempt),
      } as Record<string, string>,
    }
  }
  const real = write("real", parts.real)
  real.outputs["transfer-sha256"] = digest("c")
  const { subject } = parts.test
  if (subject.kind === "test" && subject.realSha256 === digest("0")) {
    subject.realSha256 = real.outputs["measurement-sha256"] ?? ""
  }
  return {
    static: write("static", parts.static),
    images: real,
    "test-image": write("test", parts.test),
  }
}
