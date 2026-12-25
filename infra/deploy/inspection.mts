// The final check of every CLI command, and all that `status` does. It only reads, and it asks what is
// true now instead of trusting what the command said. Whatever cannot be observed is a problem.
import { readFileSync } from "node:fs"

import { messageOf, type SlotHealth } from "./health.mts"
import type { NginxWorkerGeneration } from "./nginx.mts"
import { execDocker, slotFilters } from "./runtime.mts"
import {
  OrchestratorError,
  SERVICES,
  SLOTS,
  activeSlotOf,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
  type Service,
  type ServiceState,
  type Slot,
  type SlotRecord,
  type StateStore,
} from "./state.mts"

export type Problem = {
  // Absent when the problem is of the whole installation.
  readonly service?: Service
  readonly code: string
  readonly containerId?: string
  readonly cause?: string
}

export type ServiceStatus = {
  readonly service: Service
  // Proven now: the active slot is ready and, on the edge, Nginx runs and can only be using that slot.
  readonly serving: boolean
  readonly active?: Pick<SlotRecord, "slot" | "digest" | "generation" | "containerId"> & {
    readonly health: SlotHealth
  }
  readonly previous?: Pick<SlotRecord, "slot" | "state" | "digest" | "generation" | "containerId"> &
    Partial<Pick<SlotRecord, "drainingSince" | "secondDeadlineAt" | "terminationSentAt">>
  // Worker processes that still drain after a rollback.
  readonly draining?: readonly string[]
}

export type Inspection = {
  readonly services: readonly ServiceStatus[]
  // Empty only when everything was observed and nothing is wrong.
  readonly problems: readonly Problem[]
}

export type SlotOccupant = { readonly id: string; readonly name: string }

export const isOccupant = (recorded: string, { id, name }: SlotOccupant): boolean =>
  recorded === name || id.startsWith(recorded)

// Live containers of a slot, started by the orchestrator or by Compose, whose single worker service
// stands for the first slot until it has two.
export const occupantsOf = async (
  options: {
    readonly context: string
    readonly environmentId: string
    readonly projectName: string
  },
  service: Service,
  slot: Slot
): Promise<readonly SlotOccupant[]> => {
  const names = [`${service}-${slot}`, ...(service === "worker" && slot === "a" ? ["worker"] : [])]
  const searches = [
    slotFilters(options.environmentId, service, slot),
    ...names.map((name) => [
      ...["--filter", `label=com.docker.compose.project=${options.projectName}`],
      ...["--filter", `label=com.docker.compose.service=${name}`],
    ]),
  ]
  const found = await Promise.all(
    searches.map((filters) =>
      execDocker(options.context, [
        ...["ps", "--no-trunc", "--format", "{{.ID}}|{{.Names}}"],
        ...filters,
      ])
    )
  )
  const lines = new Set(found.flatMap(({ stdout }) => stdout.split(/\r?\n/).filter(Boolean)))
  return [...lines].map((line) => {
    const [id = "", name = ""] = line.split("|")
    return { id, name }
  })
}

// A worker that Nginx is replacing right now, or a process that ends while it is listed, must not
// pass for an outage.
const NGINX_ATTEMPTS = 3
const NGINX_RETRY_MS = 500

export const observeNginx = async (
  workers: () => Promise<NginxWorkerGeneration>
): Promise<Problem | undefined> => {
  let problem: Problem | undefined
  for (let attempt = 1; attempt <= NGINX_ATTEMPTS; attempt++) {
    try {
      const { workerPids, activeWorkerPids = workerPids } = await workers()
      if (activeWorkerPids.length > 0) return undefined
      problem = { code: "nginx_without_workers" }
    } catch (error) {
      problem = { code: "nginx_unobservable", cause: messageOf(error) }
    }
    if (attempt < NGINX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, NGINX_RETRY_MS))
    }
  }
  return problem
}

type Draining = { readonly containerId: string | null; readonly secondDeadlineAt?: string }

const drainingOf = (state: ServiceState): readonly Draining[] =>
  SLOTS.flatMap((slot) => {
    const record = state.slots[slot]
    return [...(record.state === "draining" ? [record] : []), ...(record.drainingProcesses ?? [])]
  })

export type InspectionOptions = {
  readonly store: StateStore
  readonly includePath: string
  readonly workers: () => Promise<NginxWorkerGeneration>
  readonly observe: (
    service: Service,
    record: SlotRecord
  ) => Promise<{ readonly health: SlotHealth; readonly cause: string }>
  readonly occupants: (service: Service, slot: Slot) => Promise<readonly SlotOccupant[]>
}

export const inspectInstallation = async (options: InspectionOptions): Promise<Inspection> => {
  const { store, includePath } = options
  const nginx = await observeNginx(options.workers)
  let include = ""
  try {
    include = readFileSync(includePath, "utf8")
  } catch {
    // Each service reports that nothing names its slot.
  }

  const inspectService = async (
    service: Service
  ): Promise<{ readonly status: ServiceStatus; readonly problems: readonly Problem[] }> => {
    let state: ServiceState
    try {
      state = await store.readService(service)
    } catch (error) {
      const code = error instanceof OrchestratorError ? error.code : "state_unreadable"
      return {
        status: { service, serving: false },
        problems: [{ service, code, cause: messageOf(error) }],
      }
    }
    const active = state.slots[activeSlotOf(state)]
    const previous = state.slots[otherSlotOf(active.slot)]

    // What leaves in doubt which slot answers, or whether it does.
    const doubts: Problem[] = []
    const { health, cause } = await options.observe(service, active)
    if (health !== "ready") {
      doubts.push({
        ...{ service, code: `active_slot_${health}`, cause },
        ...(active.containerId ? { containerId: active.containerId } : {}),
      })
    }
    const known = [
      active.containerId,
      ...drainingOf(state).map(({ containerId }) => containerId),
    ].filter((id) => id !== null)
    for (const slot of SLOTS) {
      try {
        for (const occupant of await options.occupants(service, slot)) {
          if (known.some((recorded) => isOccupant(recorded, occupant))) continue
          doubts.push({ service, code: "orphan_slot_container", containerId: occupant.name })
        }
      } catch (error) {
        doubts.push({ service, code: "slot_unobservable", cause: messageOf(error) })
      }
    }
    if (service !== "worker") {
      try {
        if (parseActiveSlotFromUpstreams(include, service) !== active.slot) {
          doubts.push({ service, code: "include_diverges_from_state" })
        }
      } catch (error) {
        doubts.push({ service, code: "include_without_slot", cause: messageOf(error) })
      }
      // The same traces that make retire() ask for a new proof.
      const unlisted =
        previous.state === "draining" &&
        !previous.terminationSentAt &&
        !previous.retiringWorkerPids?.length
      if (previous.retirementBlockedAt || unlisted) {
        doubts.push({
          ...{ service, code: "loaded_include_unproven" },
          ...(previous.containerId ? { containerId: previous.containerId } : {}),
        })
      }
    }

    const now = store.clock.now().getTime()
    const overdue = drainingOf(state).flatMap(({ containerId, secondDeadlineAt }): Problem[] =>
      secondDeadlineAt && Date.parse(secondDeadlineAt) <= now
        ? [{ service, code: "second_limit_exceeded", ...(containerId ? { containerId } : {}) }]
        : []
    )
    const history = SLOTS.flatMap((slot) => state.slots[slot].drainingProcesses ?? [])
    const { slot, digest, generation, containerId } = previous
    return {
      status: {
        service,
        serving: doubts.length === 0 && (service === "worker" || !nginx),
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
      },
      problems: [...doubts, ...overdue],
    }
  }

  const inspected = await Promise.all(SERVICES.map(inspectService))
  return {
    services: inspected.map(({ status }) => status),
    problems: [...(nginx ? [nginx] : []), ...inspected.flatMap(({ problems }) => problems)],
  }
}
