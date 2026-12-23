import { fileURLToPath as realFileURLToPath } from "node:url"

// Test-only hook: main.ts computes paths from its standard apps/web/dist URLs; redirect the server
// directory to the temporary Node build while the module runs unchanged.
export const fileURLToPath = (url: URL | string, options?: { windows?: boolean }): string => {
  const value = realFileURLToPath(url, options)
  const serverDir = process.env.TEST_WEB_SERVER_DIR
  if (
    serverDir &&
    ["/dist/server", "\\dist\\server", "/dist/server/", "\\dist\\server\\"].some((suffix) =>
      value.endsWith(suffix)
    )
  ) {
    return serverDir
  }
  return value
}
