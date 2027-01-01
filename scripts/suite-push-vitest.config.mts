// The protected pre-push and test:changed --quick configuration. It is loaded only through
// --config when suite-run receives the exact files in PORTFOLIO_SUITE_PUSH_FILES, never by
// importing the common configuration or one of its projects. Guide: aicontext/testes.md.
import { resolve } from "node:path"

import { forPush, PUSH_FILES, SETUP } from "./suite-push.mts"

const root = resolve(import.meta.dirname, "..")
const setupFiles = SETUP.map((file) => resolve(root, file))
const files = process.env[PUSH_FILES]
if (files === undefined) {
  throw new Error(`${PUSH_FILES} is required for the protected Vitest configuration`)
}

export default forPush(
  {
    test: {
      projects: [
        {
          test: {
            name: "functional",
            root,
            setupFiles: setupFiles,
          },
        },
      ],
    },
  },
  files
)
