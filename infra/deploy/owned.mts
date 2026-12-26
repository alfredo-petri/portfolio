// Which containers this deployment may remove or signal: those recorded in the state of a service,
// and the ones that a durable operation intent still claims. Nothing else is ours.
import { isSameContainer, type KnownContainer } from "./container-identity.mts"
import type { SlotOccupant } from "./runtime.mts"
import type { ServiceState, Slot } from "./state.mts"

export type Ownership = {
  readonly recorded: readonly string[]
  // Slots whose record says an operation began and did not prove its end.
  readonly intentSlots: readonly Slot[]
}

export const ownedBy = (state: ServiceState, extra: readonly string[] = []): Ownership => ({
  recorded: [
    ...extra,
    ...Object.values(state.slots).flatMap((record) => [
      ...(record.containerId ? [record.containerId] : []),
      ...(record.drainingProcesses ?? []).map((entry) => entry.containerId),
    ]),
  ],
  intentSlots: Object.values(state.slots)
    .filter((record) => record.retirementBlockedAt !== undefined)
    .map(({ slot }) => slot),
})

export const ownsRecorded = (ownership: Ownership, container: KnownContainer): boolean =>
  ownership.recorded.some((recorded) => isSameContainer(recorded, container))

export const ownsOccupant = (ownership: Ownership, occupant: SlotOccupant): boolean =>
  ownsRecorded(ownership, occupant) ||
  (occupant.managed === true &&
    occupant.slot !== undefined &&
    ownership.intentSlots.includes(occupant.slot as Slot))

export const ownsInstance = (
  ownership: Ownership,
  instance: {
    readonly containerId: string
    readonly dockerId?: string
    readonly slot: Slot
    readonly managed?: boolean
  }
): boolean =>
  ownsRecorded(ownership, { id: instance.dockerId, name: instance.containerId }) ||
  (instance.managed !== false && ownership.intentSlots.includes(instance.slot))
