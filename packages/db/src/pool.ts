import type pg from "pg"

type PoolTracking = {
  clients: Set<pg.PoolClient>
  stop: () => void
}

const trackedPools = new WeakMap<pg.Pool, PoolTracking>()

// Track every client from connect until its socket is fully removed. pg-pool drops clients from
// totalCount before its asynchronous remove event, so totalCount cannot tell when sockets close.
const trackPool = (pool: pg.Pool): PoolTracking => {
  const existing = trackedPools.get(pool)
  if (existing) return existing
  const clients = new Set<pg.PoolClient>()
  const handleConnect = (client: pg.PoolClient) => {
    clients.add(client)
  }
  const handleRemove = (client: pg.PoolClient) => {
    clients.delete(client)
  }
  pool.on("connect", handleConnect)
  pool.on("remove", handleRemove)
  const tracking: PoolTracking = {
    clients,
    stop: () => {
      pool.off("connect", handleConnect)
      pool.off("remove", handleRemove)
      trackedPools.delete(pool)
    },
  }
  trackedPools.set(pool, tracking)
  return tracking
}

// pg-pool reports errors from idle clients through the pool "error" event, but it removes its own
// listener while a client is checked out. Keep a listener attached during checkout as well, and
// remove it on release so an idle failure is reported only by the pool event.
export const listenPoolErrors = (pool: pg.Pool, onError: (error: Error) => void): (() => void) => {
  const tracking = trackPool(pool)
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
    tracking.stop()
  }
}

const POOL_CLOSE_TIMEOUT_MS = 2_000

// pg-pool resolves end() before its sockets finish closing, which races DROP DATABASE ... WITH
// (FORCE), and end() never resolves while a client is checked out. Bound the whole shutdown and
// report false when clients did not drain. pool.end() failures are swallowed here so shutdown has
// no unhandled rejection; callers decide how to exit when false is returned.
export const closePool = async (
  pool: pg.Pool,
  { timeoutMs = POOL_CLOSE_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<boolean> => {
  const tracking = trackPool(pool)
  if (!pool.ended && !pool.ending) {
    try {
      void pool.end().catch(() => undefined)
    } catch {
      return false
    }
  }
  const drained = (): boolean => pool.ended && tracking.clients.size === 0
  const deadline = Date.now() + timeoutMs
  while (!drained() && Date.now() < deadline) {
    const remaining = deadline - Date.now()
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(10, Math.max(1, remaining)))
    })
  }
  return drained()
}
