// The test doubles know a container by its name. As with Docker, it also has an ID, and a reference to
// it is resolved by the same function as in the adapters.
import { createHash } from "node:crypto"

import { isSameContainer } from "../../container-identity.mts"

export const dockerIdOf = (name: string): string => createHash("sha256").update(name).digest("hex")

export const refersTo = (reference: string, name: string): boolean =>
  isSameContainer(reference, { id: dockerIdOf(name), name })

export const isAmong = (references: readonly string[] | undefined, name: string): boolean =>
  references?.some((reference) => refersTo(reference, name)) === true
