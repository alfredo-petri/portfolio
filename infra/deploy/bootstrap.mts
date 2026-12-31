// First installation: records which containers are already in service, once. Everything is read and
// checked before the first file is written, and a file that exists is never touched. A run that died
// between two files is completed by the next one.
import { readFileSync } from "node:fs"

import type { ComposeModel } from "./compose-spec.mts"
import { isSameContainer } from "./container-identity.mts"
import { assertReleaseContainer, repositoryOf } from "./release.mts"
import { observeNginx } from "./inspection.mts"
import type { NginxWorkerGeneration } from "./nginx.mts"
import { execDocker, occupantsOf, slotLabels } from "./runtime.mts"
import { messageOf, type SlotHealth } from "./health.mts"
import {
  OrchestratorError,
  SERVICES,
  SLOTS,
  STATE_MISSING,
  activeSlotOf,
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
  await assertReleaseContainer(options.context, { containerId, digest }).catch((error: unknown) =>
    refuse(service, `container ${containerId}: ${messageOf(error)}`, { containerId })
  )
  return { service, slot, containerId, digest, generation: Number(generation) || 1 }
}

// The one container that serves, and the only one in both slots of the service. `recorded` is what an
// earlier run saw, and must still be true.
const inService = async (
  options: BootstrapOptions,
  service: Service,
  include: string,
  recorded?: ServiceState
): Promise<InitialContainer> => {
  // Stopped containers record nothing and are not signalled; recover() reports the unrecorded ones.
  const present = async (slot: Slot) =>
    (await occupantsOf(options, service, slot)).filter((occupant) => occupant.stopped !== true)
  const occupants = { a: await present("a"), b: await present("b") }
  const active = recorded?.slots[activeSlotOf(recorded)]
  const included = service === "worker" ? undefined : parseActiveSlotFromUpstreams(include, service)
  const slot = active?.slot ?? included ?? (occupants.a.length > 0 ? "a" : "b")
  if (included && included !== slot) {
    refuse(service, `its state says slot ${slot} and the include names the other one`, { slot })
  }
  const [first] = occupants[slot]
  const serving = active ? active.containerId : first?.id
  if (!serving) return refuse(service, `slot ${slot} has no running container`, { slot })
  const known = [
    serving,
    ...Object.values(recorded?.slots ?? {}).flatMap((record) => [
      ...(record.state === "draining" && record.containerId ? [record.containerId] : []),
      ...(record.drainingProcesses ?? []).map((entry) => entry.containerId),
    ]),
  ]
  for (const entry of SLOTS) {
    const others = occupants[entry].filter(
      (found) => !known.some((id) => isSameContainer(id, found))
    )
    if (others.length === 0) continue
    refuse(service, `slot ${entry} also has a running container, which must be stopped first`, {
      slot: entry,
      containerIds: (entry === slot && !active ? occupants[entry] : others).map(({ id }) => id),
    })
  }
  const container = active?.digest
    ? { service, slot, containerId: serving, digest: active.digest, generation: active.generation }
    : await identify(options, service, slot, serving)
  const { health, cause } = await options.observe(container)
  if (health !== "ready") {
    refuse(service, `container ${serving} is not ready: ${cause}`, { slot, containerId: serving })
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
  for (const state of recorded) await inService(options, state.service, include, state)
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
