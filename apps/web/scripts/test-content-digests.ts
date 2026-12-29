// Writes what the build compares to tell the test content from the one of the site (Spec 005, CA-40).
// A unit test fails when the test files and the versioned hashes diverge.
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"

import { digestsOf } from "../src/content/origin.ts"
import { testContentFiles } from "../src/test/test-content.ts"

const path = resolve(import.meta.dirname, "../src/content/test-content-digests.json")
writeFileSync(path, `${JSON.stringify(digestsOf(testContentFiles()), null, 2)}\n`)
console.log(`wrote ${path}`)
