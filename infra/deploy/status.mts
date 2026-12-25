// Read-only view of the slots for the operator: what the state records, what the include names and
// what answers now.
import { existsSync, readFileSync } from "node:fs"

import type { SlotHealth } from "./health.mts"
import {
  OrchestratorError,
  SERVICES,
  activeSlotOf,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
  type Service,
  type ServiceState,
  type Slot,
  type SlotRecord,
  type StateStore,
} from "./state.mts"

export type ServiceStatus = {
  readonly service: Service
  // Whether the slot that the state records as active is ready now.
  readonly serving: boolean
  readonly active?: Pick<SlotRecord, "slot" | "digest" | "generation" | "containerId"> & {
    readonly health: SlotHealth
  }
  readonly previous?: Pick<SlotRecord, "slot" | "state" | "digest" | "generation" | "containerId"> &
    Partial<Pick<SlotRecord, "drainingSince" | "secondDeadlineAt" | "terminationSentAt">>
  // Worker processes that still drain after a rollback.
  readonly draining?: readonly string[]
  // What an operator has to look at. Empty when nothing is wrong.
  readonly problems: readonly string[]
}

type Draining = { readonly containerId: string | null; readonly secondDeadlineAt?: string }

const drainingOf = (state: ServiceState): readonly Draining[] =>
  Object.values(state.slots).flatMap((record) => [
    ...(record.state === "draining" ? [record] : []),
    ...(record.drainingProcesses ?? []),
  ])

// Containers that drain past the second limit. The alert is raised once; this stays true until the
// slot is retired.
export const overdueIn = (state: ServiceState, now: Date): readonly string[] =>
  drainingOf(state).flatMap(({ containerId, secondDeadlineAt }) =>
    secondDeadlineAt && Date.parse(secondDeadlineAt) <= now.getTime() ? [containerId ?? ""] : []
  )

export const readStatus = (options: {
  readonly store: StateStore
  readonly includePath: string
  readonly observe: (service: Service, record: SlotRecord) => Promise<SlotHealth>
  // Live containers of a slot that the state gives as retired. Undefined when Docker cannot tell.
  readonly occupants: (service: Service, slot: Slot) => Promise<readonly string[] | undefined>
}): Promise<readonly ServiceStatus[]> => {
  const { store, includePath } = options
  const include = existsSync(includePath) ? readFileSync(includePath, "utf8") : ""
  return Promise.all(
    SERVICES.map(async (service): Promise<ServiceStatus> => {
      let state: ServiceState
      try {
        state = await store.readService(service)
      } catch (error) {
        const code = error instanceof OrchestratorError ? error.code : "state_unreadable"
        return { service, serving: false, problems: [code] }
      }
      const problems: string[] = []
      const active = state.slots[activeSlotOf(state)]
      const previous = state.slots[otherSlotOf(active.slot)]
      const health = await options.observe(service, active)
      if (health !== "ready") problems.push(`active_slot_${health}`)
      if (service !== "worker") {
        try {
          if (parseActiveSlotFromUpstreams(include, service) !== active.slot) {
            problems.push("include_diverges_from_state")
          }
        } catch {
          problems.push("include_without_slot")
        }
      }
      if (previous.state === "retired") {
        const live = await options.occupants(service, previous.slot)
        if (!live) problems.push("slot_unobservable")
        else if (live.length > 0) problems.push(`orphan_slot_container ${live.join(" ")}`)
      }
      for (const containerId of overdueIn(state, store.clock.now())) {
        problems.push(`second_limit_exceeded ${containerId}`)
      }
      const history = (previous.drainingProcesses ?? []).concat(active.drainingProcesses ?? [])
      const { slot, digest, generation, containerId } = previous
      return {
        service,
        serving: health === "ready",
        active: {
          slot: active.slot,
          digest: active.digest,
          generation: active.generation,
          containerId: active.containerId,
          health,
        },
        previous: {
          ...{ slot, state: previous.state, digest, generation, containerId },
          ...(previous.drainingSince ? { drainingSince: previous.drainingSince } : {}),
          ...(previous.secondDeadlineAt ? { secondDeadlineAt: previous.secondDeadlineAt } : {}),
          ...(previous.terminationSentAt ? { terminationSentAt: previous.terminationSentAt } : {}),
        },
        ...(history.length > 0 ? { draining: history.map((entry) => entry.containerId) } : {}),
        problems,
      }
    })
  )
}
