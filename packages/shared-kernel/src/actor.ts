// Delegated users and agents will be new variants; adding one is a contract change (Spec 003).
export type Actor =
  | { type: "anonymous" }
  | { type: "user"; userId: string }
  | { type: "system"; name: string }

export const actorKey = (actor: Actor): string => {
  switch (actor.type) {
    case "anonymous":
      return "anonymous"
    case "user":
      return `user:${actor.userId}`
    case "system":
      return `system:${actor.name}`
  }
}
