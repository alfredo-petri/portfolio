// Rehearses RF1 and RF2 (Spec 005, section 7, CA-35 and CA-40) on servers of this machine that are
// already running. In the CI, scripts/release-measure.mts measures each surface in its own job.
// Guide: aicontext/testes.md.
import { resolve } from "node:path"
import { parseArgs } from "node:util"

import { runCommand } from "./failures.ts"
import type { Bases } from "./judge.ts"
import { rehearse } from "./rehearsal.ts"

const text = { type: "string", multiple: true } as const
const { values } = parseArgs({ options: { static: text, real: text, test: text, out: text } })
const required = (name: keyof typeof values): string => {
  const [value, ...others] = values[name] ?? []
  if (others.length > 0) throw new Error(`--${name} is repeated`)
  if (!value) throw new Error(`--${name} is required`)
  return value
}
/** Only a server of this machine: the measurement never leaves it. */
const base = (name: "static" | "real" | "test"): string => {
  const value = required(name)
  if (!/^https?:\/\/127\.0\.0\.1:\d+$/.test(value)) {
    throw new Error(`--${name} must be http(s)://127.0.0.1:<port>`)
  }
  return value
}

const bases: Bases = { static: base("static"), real: base("real"), test: base("test") }
const out = resolve(required("out"))

await runCommand("measurement", () => rehearse({ bases, out }))
