// What every command of the operator CLI goes through: one lock from its first read to its last, the
// operation, and the final check that decides the exit code.
import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { InitialContainer } from "./bootstrap.mts"
import { messageOf } from "./health.mts"
import type { Inspection } from "./inspection.mts"
import type { NginxEdgeOrchestrator } from "./nginx.mts"
import {
  DEPLOYMENT_LOCKED,
  OrchestratorError,
  SERVICES,
  StateStore,
  type Service,
} from "./state.mts"
import type { WorkerOrchestrator } from "./worker.mts"

export const EXIT = {
  // Done, and the final check found nothing wrong in the installation.
  ok: 0,
  // The operation failed or was refused. The error says why.
  failed: 1,
  // Wrong arguments or configuration. Nothing was done.
  usage: 2,
  // The operation ended, but it raised an alert or the final check found a problem.
  attention: 3,
  // Another operation holds the deployment lock. Nothing was done.
  locked: 75,
} as const
export type Outcome = keyof typeof EXIT

export type Request =
  | { readonly command: "status" }
  | { readonly command: "init" }
  | { readonly command: "recover" }
  | { readonly command: "retire"; readonly service?: Service }
  | { readonly command: "rollback"; readonly service: Service }
  | { readonly command: "promote"; readonly service: Service; readonly digest: string }
type Command = Request["command"]

export type Failure = {
  readonly code: string
  readonly message: string
  readonly details: Readonly<Record<string, unknown>>
}

export type Installation = {
  // Only to take the lock.
  readonly store: StateStore
  // Built on a HeldStateStore.
  readonly edge: Pick<NginxEdgeOrchestrator, "promote" | "rollback" | "retire" | "recover">
  readonly worker: Pick<WorkerOrchestrator, "promote" | "rollback" | "retire">
  readonly recordInitialState: () => Promise<{
    readonly created: readonly InitialContainer[]
    readonly kept: readonly Service[]
  }>
  readonly inspect: () => Promise<Inspection>
  // On the lock: before the operation and after its last read.
  readonly start?: () => Promise<void>
  readonly end?: () => Promise<void>
}

// The store of what runs inside a command, which already holds the lock.
export class HeldStateStore extends StateStore {
  override async acquireLock(): Promise<() => Promise<void>> {
    return async () => undefined
  }
}

type Operation = {
  readonly result?: unknown
  readonly alert?: boolean
  readonly error?: Failure
}

const operationOf = (result: { readonly alert: boolean }): Operation => ({
  result,
  alert: result.alert,
})

export const failureOf = (error: unknown): Failure => ({
  code: error instanceof OrchestratorError ? error.code : "unexpected",
  message: messageOf(error),
  details: error instanceof OrchestratorError ? error.details : {},
})

const OPERATIONS: {
  readonly [C in Command]: (
    installation: Installation,
    request: Extract<Request, { readonly command: C }>
  ) => Promise<Operation>
} = {
  status: async () => ({}),
  init: async ({ recordInitialState, edge }) => {
    const recorded = await recordInitialState()
    // The include on disk names these containers. Only a proven reload tells that Nginx loaded it.
    // The operator only asked to record, so nothing that is running may be stopped for it.
    const recovery = await edge.recover({ touchUnrecorded: false })
    return { result: { ...recorded, recovery }, alert: recovery.alert }
  },
  promote: async ({ edge, worker }, { service, digest }) =>
    operationOf(
      service === "worker" ? await worker.promote(digest) : await edge.promote(service, digest)
    ),
  rollback: async ({ edge, worker }, { service }) =>
    operationOf(service === "worker" ? await worker.rollback() : await edge.rollback(service)),
  recover: async ({ edge }) => operationOf(await edge.recover()),
  retire: async ({ edge, worker }, { service }) => {
    // A service in trouble must not keep the others from being retired.
    const results: object[] = []
    const failures: Failure[] = []
    let alert = false
    for (const entry of service ? [service] : SERVICES) {
      try {
        const result = entry === "worker" ? await worker.retire() : await edge.retire(entry)
        alert ||= result.alert
        results.push(result)
      } catch (error) {
        const { code, message, details } = failureOf(error)
        const failure = { code, message, details: { ...details, service: entry } }
        failures.push(failure)
        results.push({ service: entry, error: failure })
      }
    }
    const [error] = failures
    return { result: service ? results[0] : results, alert, ...(error ? { error } : {}) }
  },
}

export const COMMANDS = Object.keys(OPERATIONS) as readonly Command[]

export type Ending = {
  readonly outcome: Outcome
  readonly result?: unknown
  readonly error?: Failure
  readonly problems?: Inspection["problems"]
}

// The owner that the lock file describes, for the operator who was refused.
const lockOwner = (directory: string): unknown => {
  try {
    const { pid, purpose, at } = JSON.parse(
      readFileSync(join(directory, ".deploy.lock"), "utf8")
    ) as Record<string, unknown>
    return { pid, purpose, at }
  } catch {
    return undefined
  }
}

export const perform = async (request: Request, installation: Installation): Promise<Ending> => {
  const { store } = installation
  let release: () => Promise<void>
  try {
    release = await store.acquireLock(request.command)
  } catch (error) {
    const failure = failureOf(error)
    if (failure.code !== DEPLOYMENT_LOCKED) return { outcome: "failed", error: failure }
    const details = { ...failure.details, owner: lockOwner(store.directory) }
    return { outcome: "locked", error: { ...failure, details } }
  }
  try {
    const prepared = await installation.start?.().then(
      () => undefined,
      (thrown: unknown): Operation => ({ error: failureOf(thrown) })
    )
    if (prepared) return { outcome: "failed", ...prepared }
    const operate = OPERATIONS[request.command] as (
      installation: Installation,
      request: Request
    ) => Promise<Operation>
    const { result, alert, error } = await operate(installation, request).catch(
      (thrown: unknown): Operation => ({ error: failureOf(thrown) })
    )
    const { services, problems } = await installation.inspect().catch(
      (thrown: unknown): Inspection => ({
        services: [],
        problems: [{ code: "inspection_failed", cause: messageOf(thrown) }],
      })
    )
    return {
      outcome: error ? "failed" : alert || problems.length > 0 ? "attention" : "ok",
      result: request.command === "status" ? services : result,
      ...(error ? { error } : {}),
      problems,
    }
  } finally {
    await installation.end?.().catch(() => undefined)
    await release()
  }
}
