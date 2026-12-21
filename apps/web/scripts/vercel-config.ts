// Writes the root vercel.json from the redirect rules (spec 002, R5). A unit test fails when the
// versioned file and the generated configuration diverge.
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"

import { buildVercelConfig, serializeVercelConfig } from "../src/deploy/vercel-config.ts"

const path = resolve(import.meta.dirname, "../../../vercel.json")
writeFileSync(path, serializeVercelConfig(buildVercelConfig()))
console.log(`wrote ${path}`)
