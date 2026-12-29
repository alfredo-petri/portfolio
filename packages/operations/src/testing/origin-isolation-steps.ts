import { spawn, type ChildProcess } from "node:child_process"

type Limits = { ready: number; exit: number }
type Options = {
  limits?: Limits
  start?: (command: string, args: readonly string[]) => ChildProcess
}
const LIMITS: Limits = { ready: 10_000, exit: 10_000 }
const start = (command: string, args: readonly string[]): ChildProcess =>
  spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] })

// Runs something while a process is alive beside it, from the line "ready" that it prints to its
// exit. A signal is not an exit: until then the process still shows its mounts, and the next scenario
// would be refused because of the one before. Nothing here waits without a limit.
export const beside = async <Result>(
  [command, ...args]: readonly string[],
  use: (child: ChildProcess) => Promise<Result>,
  { limits = LIMITS, start: begin = start }: Options = {}
): Promise<Result> => {
  const child = begin(command!, args)
  const name = [command, ...args].join(" ").slice(0, 80)
  // How it ended, whoever is waiting at that moment; one that never started also ended.
  let ended: { reason: string; killed: boolean } | null = null
  const over = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      ended = { reason: error.message, killed: false }
      resolve()
    })
    child.once("exit", (code, signal) => {
      ended ??= { reason: `it ended with ${code ?? signal}`, killed: signal === "SIGKILL" }
      resolve()
    })
  })
  const within = async <Value>(
    awaited: Promise<Value>,
    limit: number,
    problem: string
  ): Promise<Value> => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${name} is ${problem}`)), limit)
    })
    try {
      return await Promise.race([awaited, late])
    } finally {
      clearTimeout(timer)
    }
  }
  const stop = async (): Promise<void> => {
    if (ended === null) child.kill("SIGKILL")
    await within(over, limits.exit, `still running ${limits.exit} ms after SIGKILL`)
  }
  const ready = new Promise<void>((resolve) => {
    let printed = ""
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      printed += text
      if (/^ready$/m.test(printed)) resolve()
    })
  })
  const beforeReady = over.then(() => {
    throw new Error(`${name} ended before it was ready: ${ended?.reason}`)
  })
  beforeReady.catch(() => undefined)

  let result: Result
  try {
    const problem = `not ready after ${limits.ready} ms`
    await within(Promise.race([ready, beforeReady]), limits.ready, problem)
    result = await use(child)
  } catch (error) {
    // The first reason is the one that matters.
    await stop().catch(() => undefined)
    throw error
  }
  await stop()
  // If it did not wait for the signal, what the scenario saw proves nothing. Its exit may be known
  // only now.
  const last = ended as { reason: string; killed: boolean } | null
  if (last?.killed !== true) {
    throw new Error(`${name} ended before the scenario did: ${last?.reason}`)
  }
  return result
}

// Where the rest of a scenario needs the registration. A refusal that nobody reads only shows up
// later, as a state that is not there.
export const requireRegistered = (name: string, outcome: string): void => {
  if (outcome !== "registered") throw new Error(`${name} was not registered: ${outcome}`)
}
