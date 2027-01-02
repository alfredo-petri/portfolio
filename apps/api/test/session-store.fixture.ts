import { isDeepStrictEqual } from "node:util"

import type { SessionBinding, SessionStore } from "../src/mcp/transport/ports.ts"

type StoredSession = { binding: SessionBinding; expiresAt: number; ready: boolean }

const snapshotBinding = ({
  resource,
  organizationId,
  subjectId,
  clientId,
  reference,
  authorizationId,
}: SessionBinding): SessionBinding => ({
  resource,
  organizationId,
  subjectId,
  clientId,
  reference,
  authorizationId,
})

// Deterministic IDs and controls belong only to this test fixture.
export const createSessions = (capacity = 2) => {
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError("Invalid session capacity")
  const sessions = new Map<string, StoredSession>()
  let lastId = 0
  const control = {
    now: new Date("2026-01-01T00:00:00.000Z"),
    // Simulate a change after find but before the atomic markReady operation.
    meanwhile: () => {},
    transitions: 0,
    forget: (id: string) => {
      sessions.delete(id)
    },
    replaceBinding: (id: string, binding: SessionBinding) => {
      const session = sessions.get(id)
      if (session) session.binding = snapshotBinding(binding)
    },
  }
  const own = (id: string, binding: SessionBinding) => {
    const session = sessions.get(id)
    const now = control.now.getTime()
    if (!session || !Number.isFinite(now)) return null
    if (now >= session.expiresAt) {
      sessions.delete(id)
      return null
    }
    return isDeepStrictEqual(session.binding, snapshotBinding(binding)) ? session : null
  }
  const store: SessionStore = {
    open: async (binding, expiresAt) => {
      const now = control.now.getTime()
      const deadline = expiresAt.getTime()
      if (!Number.isFinite(now) || !Number.isFinite(deadline) || now >= deadline) return null
      for (const [id, session] of sessions) {
        if (now >= session.expiresAt) sessions.delete(id)
      }
      if (sessions.size >= capacity || lastId === Number.MAX_SAFE_INTEGER) return null
      lastId += 1
      const id = `session-${lastId}`
      sessions.set(id, { binding: snapshotBinding(binding), expiresAt: deadline, ready: false })
      return id
    },
    find: async (id, binding) => {
      const session = own(id, binding)
      return session && { ready: session.ready }
    },
    markReady: async (id, binding) => {
      control.transitions += 1
      control.meanwhile()
      // No await between the check and the change.
      const session = own(id, binding)
      if (!session) return false
      session.ready = true
      return true
    },
    close: async (id, binding) => own(id, binding) !== null && sessions.delete(id),
  }
  const opened = () =>
    Array.from(sessions.values(), ({ binding, expiresAt, ready }) => ({
      binding: snapshotBinding(binding),
      expiresAt: new Date(expiresAt),
      ready,
    }))
  return { store, opened, control }
}
