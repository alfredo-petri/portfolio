// Health of a slot container at this moment, shared by the edge and worker orchestrators.
import { OrchestratorError, SLOT_OBSERVATION_FAILED, type Slot } from "./state.mts"

// Taken from the readiness probe now. "not_ready" is a container that exists and does not serve:
// it fails the probe, is paused or keeps restarting.
export type SlotHealth = "ready" | "not_ready" | "stopped" | "unobservable"

export type UnavailableReason = Exclude<SlotHealth, "ready">

// The active slot of the service was not ready when the operation ended.
export type Unavailable<S extends string> = {
  readonly service: S
  readonly slot: Slot
  readonly containerId: string | null
  readonly reason: UnavailableReason
}

export type UnavailableAlert<S extends string> = Unavailable<S> & {
  readonly kind: "service-unavailable"
  readonly observedAt: string
}

// Long enough to tell a stable container from one that keeps restarting.
const READINESS_WINDOW_MS = 15_000

// Runtime readiness diagnostics run after the readiness deadline; the outer safety timeout must
// leave room for them to finish before it wins with a generic error.
export const READINESS_DIAGNOSTIC_ALLOWANCE_MS = 30_000

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// What the deadlines of an operation run on.
export type Time = {
  // Milliseconds since any fixed moment.
  now(): number
  // Calls `run` once after that long, unless the returned function cancels it first.
  after(ms: number, run: () => void): () => void
}

export const realTime: Time = {
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

export const withTimeout = async <T,>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  time: Time = realTime
): Promise<T> => {
  let cancel = () => {}
  const timeout = new Promise<never>((_resolve, reject) => {
    cancel = time.after(timeoutMs, () =>
      reject(new Error(`${label} timed out after ${timeoutMs} ms`))
    )
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    cancel()
  }
}

// A container that restarts again and again is given the time that the probe needs to tell it apart
// from a stable one.
export const observeHealth = async <I,>(
  runtime: {
    waitReady(instance: I, timeoutMs: number): Promise<boolean>
    isAlive(instance: I): Promise<boolean>
  },
  instance: I,
  startupTimeoutMs: number,
  time: Time = realTime
): Promise<{ readonly health: SlotHealth; readonly cause: string }> => {
  const window = Math.min(startupTimeoutMs, READINESS_WINDOW_MS)
  let cause = "the readiness probe failed"
  try {
    const ready = await withTimeout(
      runtime.waitReady(instance, window),
      window + READINESS_DIAGNOSTIC_ALLOWANCE_MS,
      "readiness observation",
      time
    )
    if (ready) return { health: "ready", cause: "" }
  } catch (error) {
    cause = messageOf(error)
    if (error instanceof OrchestratorError && error.code === SLOT_OBSERVATION_FAILED) {
      return { health: "unobservable", cause }
    }
  }
  try {
    return { health: (await runtime.isAlive(instance)) ? "not_ready" : "stopped", cause }
  } catch (error) {
    return { health: "unobservable", cause: messageOf(error) }
  }
}
