// Captures the worker environment and file actually resolved by Vitest 4, including per-file
// @vitest-environment directives and files whose tests are all skipped. The path is only evidence
// storage, never part of an identity.
import { appendFileSync } from "node:fs"

import { expect } from "vitest"

const destination = process.env.PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE
if (destination) {
  const state = expect.getState() as { testPath?: unknown; environment?: unknown }
  appendFileSync(
    destination,
    `${JSON.stringify({ testPath: state.testPath, environment: state.environment })}\n`
  )
}
