// Runs one discard as a separate process, with the privileges chosen by the container scenario.
import { discardIsolatedOrigin } from "../origin-isolation.ts"

const { now, ...options } = JSON.parse(process.argv[2]!) as Parameters<
  typeof discardIsolatedOrigin
>[0] & { now: string }

const result = await discardIsolatedOrigin({
  ...options,
  clock: { now: async () => new Date(now) },
}).catch((error: Error) => ({ discarded: false as const, reason: error.message }))
process.stdout.write(`${result.discarded ? "discarded" : result.reason}\n`)
