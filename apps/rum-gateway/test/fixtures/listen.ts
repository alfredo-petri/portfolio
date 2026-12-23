import { writeFileSync } from "node:fs"

import { listenUnixSocket as listenReal } from "@portfolio/unix-socket"

// Test-only hook: marks that startup reached the bind and optionally delays it so a signal can
// arrive while the server is still starting.
export const listenUnixSocket: typeof listenReal = async (options) => {
  const marker = process.env.TEST_RUM_LISTEN_MARKER
  if (marker) {
    writeFileSync(marker, "waiting")
    const delay = Number(process.env.TEST_RUM_LISTEN_DELAY_MS ?? "0")
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return listenReal(options)
}
