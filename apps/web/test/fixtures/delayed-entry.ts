import { writeFileSync } from "node:fs"

const marker = process.env.TEST_WEB_ENTRY_MARKER
if (marker) writeFileSync(marker, "loading")
const delay = Number(process.env.TEST_WEB_ENTRY_DELAY_MS ?? "0")
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
const url = process.env.TEST_WEB_ENTRY_URL
if (!url) throw new Error("The test needs an entry URL")
const entry = (await import(url)) as {
  handler: (req: unknown, res: unknown) => unknown
  options: { client: string }
}
export const handler = entry.handler
export const options = entry.options
