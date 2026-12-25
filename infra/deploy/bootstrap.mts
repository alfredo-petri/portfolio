// First installation: records which containers are already in service, once. Everything is read and
// checked before the first file is written, and a file that exists is never touched. A run that died
// between two files is completed by the next one.
import { readFileSync } from "node:fs"

import type { ComposeModel } from "./compose-spec.mts"
import { repositoryOf } from "./release.mts"
import { observeNginx } from "./inspection.mts"
import type { NginxWorkerGeneration } from "./nginx.mts"
import { execDocker, isOccupant, occupantsOf, slotLabels } from "./runtime.mts"
import type { SlotHealth } from "./health.mts"
import {
  OrchestratorError,
  SERVICES,
  STATE_MISSING,
  activeSlotOf,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
  type Service,
  type ServiceState,
  type Slot,
  type StateStore,
} from "./state.mts"

export const STATE_EXISTS = "state_exists"
export const INITIAL_CONTAINER_REFUSED = "initial_container_refused"

export type InitialContainer = {
  readonly service: Service
  readonly slot: Slot
  readonly containerId: string
  readonly digest: string
  readonly generation: number
}

export type BootstrapOptions = {
  readonly store: StateStore
  readonly includePath: string
  readonly context: string
  readonly environmentId: string
  readonly projectName: string
  readonly model: ComposeModel
  readonly workers: () => Promise<NginxWorkerGeneration>
  readonly observe: (
    container: InitialContainer
  ) => Promise<{ readonly health: SlotHealth; readonly cause: string }>
}

const refuse = (service: Service, reason: string, details: Record<string, unknown> = {}): never => {
  throw new OrchestratorError(
    INITIAL_CONTAINER_REFUSED,
    `cannot record the initial state of ${service}: ${reason}`,
    { service, ...details }
  )
}

const identify = async (
  options: BootstrapOptions,
  service: Service,
  slot: Slot,
  containerId: string
): Promise<InitialContainer> => {
  const generationLabel = Object.keys(
    slotLabels("", { service, slot, digest: "", generation: 1 })
  ).find((label) => label.endsWith(".generation"))
  const { stdout } = await execDocker(options.context, [
    ...["inspect", "--format"],
    `{{.Config.Image}}|{{index .Config.Labels "${generationLabel}"}}`,
    containerId,
  ])
  const [image = "", generation = ""] = stdout.trim().split("|")
  const [repository, digest = ""] = image.split("@")
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    refuse(service, `container ${containerId} does not run an image pinned by digest`, {
      containerId,
    })
  }
  const expected = repositoryOf(options.model, service, slot)
  if (repository !== expected) {
    refuse(service, `container ${containerId} runs ${repository} instead of ${expected}`, {
      containerId,
    })
  }
  return { service, slot, containerId, digest, generation: Number(generation) || 1 }
}

const inService = async (
  options: BootstrapOptions,
  service: Service,
  include: string
): Promise<InitialContainer> => {
  const occupants = {
    a: (await occupantsOf(options, service, "a")).map(({ id }) => id),
    b: (await occupantsOf(options, service, "b")).map(({ id }) => id),
  }
  const slot =
    service === "worker"
      ? occupants.a.length > 0
        ? "a"
        : "b"
      : parseActiveSlotFromUpstreams(include, service)
  const [containerId] = occupants[slot]
  if (!containerId) return refuse(service, `slot ${slot} has no running container`, { slot })
  if (occupants[slot].length > 1) {
    refuse(service, `more than one container runs in slot ${slot}`, {
      slot,
      containerIds: occupants[slot],
    })
  }
  const other = otherSlotOf(slot)
  if (occupants[other].length > 0) {
    refuse(service, `slot ${other} also has a running container, which must be stopped first`, {
      slot: other,
      containerIds: occupants[other],
    })
  }
  const container = await identify(options, service, slot, containerId)
  const { health, cause } = await options.observe(container)
  if (health !== "ready") {
    refuse(service, `container ${containerId} is not ready: ${cause}`, { slot, containerId })
  }
  return container
}

// A service that an earlier run recorded must still be what that run saw.
const assertStillInService = async (
  options: BootstrapOptions,
  state: ServiceState,
  include: string
): Promise<void> => {
  const { service } = state
  const {
    slot,
    digest,
    generation,
    containerId,
    drainingProcesses = [],
  } = state.slots[activeSlotOf(state)]
  if (service !== "worker" && parseActiveSlotFromUpstreams(include, service) !== slot) {
    refuse(service, `its state says slot ${slot} and the include names the other one`, { slot })
  }
  if (!containerId || !digest) return refuse(service, "its state names no container", { slot })
  const recorded = [containerId, ...drainingProcesses.map((entry) => entry.containerId)]
  const others = (await occupantsOf(options, service, slot)).filter(
    (occupant) => !recorded.some((id) => isOccupant(id, occupant))
  )
  if (others.length > 0) {
    refuse(service, `slot ${slot} has container(s) that its state does not record`, {
      slot,
      containerIds: others.map(({ name }) => name),
    })
  }
  const { health, cause } = await options.observe({
    service,
    slot,
    containerId,
    digest,
    generation,
  })
  if (health !== "ready") {
    refuse(service, `its recorded container ${containerId} is not ready: ${cause}`, {
      slot,
      containerId,
    })
  }
}

// Called with the deployment lock held.
export const recordInitialState = async (
  options: BootstrapOptions
): Promise<{
  readonly created: readonly InitialContainer[]
  readonly kept: readonly Service[]
}> => {
  const { store } = options
  const recorded: ServiceState[] = []
  for (const service of SERVICES) {
    try {
      recorded.push(await store.readService(service))
    } catch (error) {
      // A file that exists and cannot be read is a state too.
      if (!(error instanceof OrchestratorError && error.code === STATE_MISSING)) throw error
    }
  }
  const kept = recorded.map(({ service }) => service)
  if (kept.length === SERVICES.length) {
    throw new OrchestratorError(
      STATE_EXISTS,
      `every service already has a state in ${store.directory}; nothing was changed`,
      { directory: store.directory }
    )
  }
  const nginx = await observeNginx(options.workers)
  if (nginx) {
    throw new OrchestratorError(
      nginx.code,
      `Nginx must run before the first state: ${nginx.cause ?? "it has no active worker"}`
    )
  }
  const include = readFileSync(options.includePath, "utf8")
  for (const state of recorded) await assertStillInService(options, state, include)
  const created: InitialContainer[] = []
  for (const service of SERVICES) {
    if (!kept.includes(service)) created.push(await inService(options, service, include))
  }
  for (const { service, slot, digest, containerId, generation } of created) {
    await store.ensureService(service, {
      activeSlot: slot,
      activeDigest: digest,
      activeContainerId: containerId,
      generation,
      loadedIncludeUnproven: service !== "worker",
    })
  }
  return { created, kept }
}
