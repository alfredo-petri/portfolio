// Evidence files that both the alert evaluator and the heartbeat read (Spec 004, 10.1 and 10.2). Both
// languages run the same table, so a rule that exists in only one of them fails here.
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"

export type EvidenceCase = {
  file: "backup.json" | "backup-verify.json" | "erasure-export.json" | "host.json" | "evaluator.ok"
  name: string
  valid: boolean
  // Puts the case in place of the file, which does not exist yet.
  write: (path: string) => void
}

const HOUR = 3_600
const DAY = 24 * HOUR
const YEAR_2100 = 4_102_444_800
const BEFORE_THE_PROJECT = 1_700_000_000

const text =
  (content: string | Buffer) =>
  (path: string): void =>
    writeFileSync(path, content)

// Values that no evidence file may have, whatever it is about.
const FORMS: [name: string, write: (path: string) => void][] = [
  ["empty", text("")],
  ["blank", text("\n")],
  ...["{}", "[]", "[1]", "1", "null", "true", '"text"', '{"alerts":[]}', "{", '{"started_at":'].map(
    (content): [string, (path: string) => void] => [content, text(content)]
  ),
  ["text that is not UTF-8", text(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))],
  ["nested too deep", text("[".repeat(100_000))],
  ["larger than any evidence", text(`"${"x".repeat(2 * 1024 * 1024)}"`)],
  ["a directory", (path) => mkdirSync(path)],
  ["a link to nowhere", (path) => symlinkSync("/nonexistent/evidence.json", path)],
  [
    "a pipe, which would block the reader",
    (path) => {
      if (spawnSync("mkfifo", [path]).status !== 0) throw new Error("mkfifo failed")
    },
  ],
]

const linked =
  (content: string) =>
  (path: string): void => {
    rmSync(`${path}.target`, { force: true })
    writeFileSync(`${path}.target`, content)
    symlinkSync(`${path}.target`, path)
  }

const JOBS = [
  { file: "backup.json", longest: 39 * HOUR },
  { file: "backup-verify.json", longest: 30 * HOUR },
  { file: "erasure-export.json", longest: HOUR },
] as const

export const evidenceCases = (now: number): EvidenceCase[] => {
  const cases: EvidenceCase[] = []
  const add = (
    file: EvidenceCase["file"],
    valid: boolean,
    entries: Record<string, unknown>
  ): void => {
    for (const [name, value] of Object.entries(entries)) {
      const write = typeof value === "function" ? (value as EvidenceCase["write"]) : undefined
      const content = typeof value === "string" ? value : JSON.stringify(value)
      cases.push({ file, name, valid, write: write ?? text(content) })
    }
  }

  for (const { file, longest } of JOBS) {
    const finished = now - 30
    const good = {
      started_at: now - 60,
      finished_at: finished,
      succeeded: true,
      codes: [],
      valid_until: finished + longest,
    }
    const without = (key: keyof typeof good) =>
      Object.fromEntries(Object.entries(good).filter(([name]) => name !== key))
    add(file, true, {
      "the longest validity": good,
      "a new attempt after a success": { ...good, started_at: now - 5 },
      "a time inside the tolerance of the clock": {
        ...good,
        finished_at: now + 30,
        valid_until: now + 30 + longest,
      },
    })
    add(file, false, {
      ...Object.fromEntries(FORMS),
      "a link to a valid file": linked(JSON.stringify(good)),
      "only a success": { succeeded: true },
      "a success and a far validity as text": { succeeded: "true", valid_until: 9_999_999_999 },
      "cut in the middle": JSON.stringify(good).slice(0, -10),
      "two objects": `${JSON.stringify(good)}${JSON.stringify(good)}`,
      "a success without its validity": without("valid_until"),
      "no start": without("started_at"),
      "no end": without("finished_at"),
      "no result": without("succeeded"),
      "no codes": without("codes"),
      "an unknown key": { ...good, note: 1 },
      "a result as text": { ...good, succeeded: "true" },
      "a result as a number": { ...good, succeeded: 1 },
      "codes as text": { ...good, codes: "backup-set-invalid" },
      "codes that are not text": { ...good, codes: [[1]] },
      "a code of another form": { ...good, codes: ["Backup set\ninvalid"] },
      "a validity as text": { ...good, valid_until: "1e20" },
      "a validity as a boolean": { ...good, valid_until: true },
      "a null validity": { ...good, valid_until: null },
      "a validity in 2100": { ...good, valid_until: YEAR_2100 },
      "a validity of 1e20": JSON.stringify(good).replace(
        /"valid_until":\d+(\.\d+)?/,
        '"valid_until":1e20'
      ),
      "an infinite validity": JSON.stringify(good).replace(
        /"valid_until":\d+(\.\d+)?/,
        '"valid_until":1e999'
      ),
      "a validity that is not a number": JSON.stringify(good).replace(
        /"valid_until":\d+(\.\d+)?/,
        '"valid_until":NaN'
      ),
      "a validity one day beyond the longest": { ...good, valid_until: good.valid_until + DAY },
      "a validity two minutes beyond the longest": { ...good, valid_until: good.valid_until + 120 },
      "a failed attempt with a far validity": { ...good, succeeded: false, valid_until: YEAR_2100 },
      "an end in the future, as after the clock goes back": {
        ...good,
        finished_at: now + 2 * HOUR,
        valid_until: now + 3 * HOUR,
      },
      "a start in the future": { ...good, started_at: now + 2 * HOUR },
      "a start before the project": { ...good, started_at: BEFORE_THE_PROJECT },
      "an end before the project": { ...good, finished_at: BEFORE_THE_PROJECT },
      "a validity before the project": { ...good, valid_until: 1 },
      "a negative time": { ...good, started_at: -1 },
    })
  }

  const container = {
    id: "id-postgres",
    service: "postgres",
    status: "running",
    exit_code: 0,
    restarts: 0,
    health: "healthy",
  }
  const host = {
    observed_at: now,
    containers: [container, { ...container, id: "id-api-a", service: "api-a" }],
    units: { "portfolio.service": { load: "loaded", active: "active", result: "success" } },
    disks: [{ target: "/", percent: 40 }],
    origins: [{ due_at: now + DAY, discarded: false }],
  }
  const withoutOrigins = Object.fromEntries(
    Object.entries(host).filter(([name]) => name !== "origins")
  )
  add("host.json", true, {
    "a healthy host": host,
    "a container without a healthcheck": {
      ...host,
      containers: [...host.containers, { ...container, service: "worker", health: null }],
    },
    "probes that could not run": { ...host, units: null, disks: null, origins: null },
  })
  add("host.json", false, {
    ...Object.fromEntries(FORMS),
    "a link to a valid file": linked(JSON.stringify(host)),
    "a missing key": withoutOrigins,
    "an unknown key": { ...host, note: 1 },
    "an instant as text": { ...host, observed_at: String(now) },
    "an instant in the future": { ...host, observed_at: now + 2 * HOUR },
    "an instant before the project": { ...host, observed_at: BEFORE_THE_PROJECT },
    "containers as an object": { ...host, containers: {} },
    "a container with a missing key": {
      ...host,
      containers: [...host.containers, { service: "x" }],
    },
    "a container with a boolean count": {
      ...host,
      containers: [...host.containers, { ...container, restarts: true }],
    },
    "a unit as text": { ...host, units: { "portfolio.service": "active" } },
    "a disk above 100%": { ...host, disks: [{ target: "/", percent: 101 }] },
    "a disk as text": { ...host, disks: [{ target: "/", percent: "40" }] },
    "an origin that could not be read": { ...host, origins: [{ due_at: null, discarded: false }] },
    "an origin due in 2100": { ...host, origins: [{ due_at: YEAR_2100, discarded: false }] },
    "an origin with a result as text": { ...host, origins: [{ due_at: now, discarded: "false" }] },
  })

  const marker =
    (instant: number, content = "") =>
    (path: string): void => {
      writeFileSync(path, content)
      utimesSync(path, instant, instant)
    }
  add("evaluator.ok", true, { "a recent run": marker(now - 30) })
  add("evaluator.ok", false, {
    "a run in the future, as after the clock goes back": marker(now + 2 * HOUR),
    "a run before the project": marker(BEFORE_THE_PROJECT),
    "a file with content": marker(now - 30, "ok"),
    "a link to a valid file": linked(""),
    ...Object.fromEntries(FORMS.filter(([name]) => /directory|nowhere|pipe/.test(name))),
  })
  return cases
}
