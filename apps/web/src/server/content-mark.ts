import { readdirSync } from "node:fs"

import type { WebConfig } from "./config.ts"

/** Written in `dist/server` by the build with test content: the image keeps it whatever its name. */
export const TEST_CONTENT_MARK = "test-content"

/** The environment has no say in it, and a folder that cannot be listed stops the start too. */
export const refuseTestContent = (
  serverDir: string,
  { runtimeEnv }: Pick<WebConfig, "runtimeEnv">
): void => {
  if (runtimeEnv === "production" && readdirSync(serverDir).includes(TEST_CONTENT_MARK)) {
    throw new Error("A build with test content must not run in production")
  }
}
