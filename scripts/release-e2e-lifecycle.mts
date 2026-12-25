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
  run: (stack: Stack) => Promise<T> | T
  proc?: SignalProcess
}): Promise<T | undefined> => {
  let stack: Stack | undefined
  let stopPromise: Promise<void> | undefined
  let signalCode: number | undefined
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
  const handleSignal = (code: number): void => {
    if (signalCode !== undefined) return
    signalCode = code
    void stop().finally(() => proc.exit(code))
  }
  // Persistent handlers keep repeated signals from falling back to the default action and killing
  // the process in the middle of an async cleanup.
  const listeners: { signal: NodeJS.Signals; listener: () => void }[] = [
    { signal: "SIGINT", listener: () => handleSignal(130) },
    { signal: "SIGTERM", listener: () => handleSignal(143) },
    { signal: "SIGHUP", listener: () => handleSignal(129) },
  ]
  for (const { signal, listener } of listeners) proc.on(signal, listener)
  try {
    const created = await createStack((value) => {
      stack = value
    })
    if (signalCode !== undefined) return undefined
    if (stack === undefined) stack = created
    const result = await run(created)
    if (signalCode !== undefined) return undefined
    return result
  } finally {
    await stop()
    if (signalCode === undefined) {
      for (const { signal, listener } of listeners) proc.removeListener(signal, listener)
    }
  }
}
