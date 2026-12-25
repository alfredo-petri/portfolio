// First installation: records which containers are already in service, once. Everything is read and
// checked before the first file is written, and a file that exists is never touched. A run that died
// between two files is completed by the next one.
import { readFileSync } from "node:fs"

import { composeServiceOf, type ComposeModel } from "./compose-spec.mts"
import { repositoryOf } from "./release.mts"
import { execDocker, slotFilters, slotLabels } from "./runtime.mts"
import type { SlotHealth } from "./health.mts"
import {
  OrchestratorError,
  SERVICES,
  STATE_MISSING,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
  type Service,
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

// Containers that hold the slot, started by Compose or by the orchestrator.
const occupantsOf = async (
  options: BootstrapOptions,
  service: Service,
  slot: Slot
): Promise<readonly string[]> => {
  const { context, environmentId, projectName, model } = options
  const name = composeServiceOf(model, service, slot)
  // A Compose service without slots stands for the first one.
  const composed = name === service && slot !== "a" ? undefined : name
  const searches = [
    slotFilters(environmentId, service, slot),
    ...(composed
      ? [
          [
            ...["--filter", `label=com.docker.compose.project=${projectName}`],
            ...["--filter", `label=com.docker.compose.service=${composed}`],
          ],
        ]
      : []),
  ]
  const found = await Promise.all(
    searches.map((filters) =>
      execDocker(context, ["ps", "--no-trunc", "--format", "{{.ID}}", ...filters])
    )
  )
  return [...new Set(found.flatMap(({ stdout }) => stdout.split(/\s+/).filter(Boolean)))]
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
    a: await occupantsOf(options, service, "a"),
    b: await occupantsOf(options, service, "b"),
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

// Called with the deployment lock held.
export const recordInitialState = async (
  options: BootstrapOptions
): Promise<{
  readonly created: readonly InitialContainer[]
  readonly kept: readonly Service[]
}> => {
  const { store } = options
  const kept: Service[] = []
  for (const service of SERVICES) {
    try {
      await store.readService(service)
      kept.push(service)
    } catch (error) {
      // A file that exists and cannot be read is a state too.
      if (!(error instanceof OrchestratorError && error.code === STATE_MISSING)) throw error
    }
  }
  if (kept.length === SERVICES.length) {
    throw new OrchestratorError(
      STATE_EXISTS,
      `every service already has a state in ${store.directory}; nothing was changed`,
      { directory: store.directory }
    )
  }
  const include = readFileSync(options.includePath, "utf8")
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
    })
  }
  return { created, kept }
}
