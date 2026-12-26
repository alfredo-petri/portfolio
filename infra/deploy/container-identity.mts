// The only place that decides whether a recorded reference and a container are the same one. The state
// holds the name of a container that the orchestrator created, or the full ID of one that Compose had
// started. A name is only ever equal: `web-b-stray` is not `web-b`. An ID may be cut short, by Docker
// or by hand, and then its first digits identify it, whichever of the two is the short one.
export type KnownContainer = {
  // Missing for a reference that comes from the state itself, which can only be equal to another one.
  readonly id?: string | undefined
  readonly name: string
}

// Docker prints 12 digits of the 64. A recorded text of this form is an ID and never a name: the names
// that the orchestrator gives have dashes, and anybody may name a container after some digits of an ID.
const ID = /^[0-9a-f]{12,64}$/

export const isSameContainer = (recorded: string, { id, name }: KnownContainer): boolean => {
  if (recorded === "") return false
  if (id === undefined || !ID.test(recorded)) return recorded === name
  return ID.test(id) && (id.startsWith(recorded) || recorded.startsWith(id))
}

// How to refer to a listed container, also in the state: by its name, or by its ID when somebody gave
// it a name that would be read as one.
export const referenceTo = ({
  id,
  name,
}: {
  readonly id: string
  readonly name: string
}): string => (ID.test(name) ? id : name)
