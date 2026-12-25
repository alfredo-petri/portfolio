export type StoppableStack = { stop(): Promise<void> }

type SignalProcess = {
  on(signal: NodeJS.Signals, listener: () => void): unknown
  removeListener(signal: NodeJS.Signals, listener: () => void): unknown
  exit(code: number): never
}

export const runReleaseLifecycle = async <Stack extends StoppableStack, T>({
  createStack,
  run,
  proc = process,
}: {
  createStack: (onCreate: (stack: Stack) => void) => Promise<Stack>
  run: (stack: Stack, signal: AbortSignal) => Promise<T> | T
  proc?: SignalProcess
}): Promise<T | undefined> => {
  let stack: Stack | undefined
  let stopPromise: Promise<void> | undefined
  let signalCode: number | undefined
  let runPromise: Promise<T> | undefined
  const abort = new AbortController()
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      try {
        await stack?.stop()
      } finally {
        stack = undefined
      }
    })()
    return stopPromise
  }
  const handleSignal = (code: number, signal: NodeJS.Signals): void => {
    if (signalCode !== undefined) return
    signalCode = code
    abort.abort(signal)
    void (async () => {
      try {
        if (runPromise) await runPromise.catch(() => undefined)
      } finally {
        try {
          await stop()
        } finally {
          proc.exit(code)
        }
      }
    })()
  }
  // Persistent handlers keep repeated signals from falling back to the default action and killing
  // the process in the middle of an async cleanup.
  const listeners: { signal: NodeJS.Signals; listener: () => void }[] = [
    { signal: "SIGINT", listener: () => handleSignal(130, "SIGINT") },
    { signal: "SIGTERM", listener: () => handleSignal(143, "SIGTERM") },
    { signal: "SIGHUP", listener: () => handleSignal(129, "SIGHUP") },
  ]
  for (const { signal, listener } of listeners) proc.on(signal, listener)
  try {
    const created = await createStack((value) => {
      stack = value
    })
    if (signalCode !== undefined) return undefined
    if (stack === undefined) stack = created
    try {
      runPromise = Promise.resolve().then(() => run(created, abort.signal))
      const result = await runPromise
      if (signalCode !== undefined) return undefined
      return result
    } catch (error) {
      if (signalCode !== undefined) return undefined
      throw error
    }
  } finally {
    await stop()
    if (signalCode === undefined) {
      for (const { signal, listener } of listeners) proc.removeListener(signal, listener)
    }
  }
}
