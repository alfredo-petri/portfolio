import type pg from "pg"

// pg-pool reports errors from idle clients through the pool "error" event, but it removes its own
// listener while a client is checked out. Keep a listener attached during checkout as well, and
// remove it on release so an idle failure is reported only by the pool event.
export const listenPoolErrors = (pool: pg.Pool, onError: (error: Error) => void): (() => void) => {
  const checkedOut = new Map<pg.PoolClient, (error: Error) => void>()
  const handlePoolError = (error: Error) => onError(error)
  const handleAcquire = (client: pg.PoolClient) => {
    let reported = false
    const handleClientError = (error: Error) => {
      if (reported) return
      reported = true
      onError(error)
    }
    checkedOut.set(client, handleClientError)
    client.on("error", handleClientError)
  }
  const handleRelease = (_error: Error, client: pg.PoolClient) => {
    const handleClientError = checkedOut.get(client)
    if (handleClientError) {
      client.removeListener("error", handleClientError)
      checkedOut.delete(client)
    }
  }
  pool.on("error", handlePoolError)
  pool.on("acquire", handleAcquire)
  pool.on("release", handleRelease)
  return () => {
    pool.off("error", handlePoolError)
    pool.off("acquire", handleAcquire)
    pool.off("release", handleRelease)
    for (const [client, listener] of checkedOut) {
      client.off("error", listener)
    }
    checkedOut.clear()
  }
}

const POOL_CLOSE_TIMEOUT_MS = 2_000

// pg-pool resolves end() before its sockets finish closing, which races DROP DATABASE ... WITH
// (FORCE). Wait for the remove event of every client, bounded so an unreachable server cannot hang
// teardown.
export const closePool = async (
  pool: pg.Pool,
  { timeoutMs = POOL_CLOSE_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<boolean> => {
  if (pool.ended) return false
  let remaining = pool.totalCount
  let resolveDrained: (() => void) | undefined
  const drained = new Promise<void>((resolve) => {
    resolveDrained = resolve
  })
  if (remaining === 0) resolveDrained?.()
  const onRemove = () => {
    remaining -= 1
    if (remaining <= 0) resolveDrained?.()
  }
  pool.on("remove", onRemove)
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref()
  })
  try {
    await pool.end()
    return await Promise.race([drained.then(() => true), timeout.then(() => false)])
  } finally {
    clearTimeout(timer)
    pool.off("remove", onRemove)
  }
}
