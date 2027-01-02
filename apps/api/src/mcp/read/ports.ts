import type { GrantReader } from "@portfolio/access"
import type { OperationReader } from "@portfolio/contact"
import type { AuditLog } from "@portfolio/shared-kernel"

import type { LostAuthority, McpAuthorizationReader } from "./authorization.ts"

export type McpAttempt = {
  id: string
  organizationId: string
  actorKey: string
  clientId: string
  // Of the MCP authorization, never the reference that the transport resolved.
  authorizationId: string
  tool: string
  contract: number
  // As requested: it does not say that the operation exists.
  requestedOperationId: string
  traceId: string | null
  startedAt: Date
}

// About the records of the read, not about its release nor about what the client got:
// - completed: the transaction of the read was committed, with the audit entry that P2 requires;
// - refused: the authority was lost, before or after that commit, and nothing was released;
// - failed: nothing was committed;
// - uncertain: the commit had no answer, so somebody has to reconcile it.
export type McpAttemptOutcome = "completed" | "refused" | "failed" | "uncertain"
export type McpAttemptState = "pending" | McpAttemptOutcome

// Whether the state of a completed read may leave. An attempt without one was never decided, or its
// decision was not confirmed. Neither says what the client got: the answer of the commit, or the
// process itself, may be late, and then the state does not leave.
export type McpRelease =
  | { decision: "released"; grantId: string }
  | { decision: "refused"; reason: LostAuthority }

// Each write must verify that it affected exactly one row of the specified organization and ID.
// Zero rows (including a failed precondition) or more than one is an error that aborts the transaction.
export type McpAttemptLog = {
  open: (attempt: McpAttempt) => Promise<void>
  // Written in the transaction of the read, whatever it finds: the mark exists only if that
  // transaction was committed, with its audit entry. It settles an uncertain attempt, which the entry
  // of P2 cannot do: two calls may share its trace and its operation.
  markRead: (organizationId: string, id: string) => Promise<void>
  // Adds to that mark, in the same transaction, the grant that P2 chose for an allowed read, even if
  // it expired since. The audit entry of P2 has no place for it, and is not written again.
  markAllowed: (organizationId: string, id: string, grantId: string) => Promise<void>
  // Only the first outcome of a pending attempt counts; fail if it is no longer pending.
  finish: (organizationId: string, id: string, outcome: McpAttemptOutcome) => Promise<void>
  // Apart from the outcome and from the decision of the read, which it does not change. Written in the
  // last transaction, which holds the locks of the authority. Another call in the same transaction
  // replaces it.
  decideRelease: (organizationId: string, id: string, release: McpRelease) => Promise<void>
}

// Every port belongs to the same transaction. Messages are not among them. Ports must yield the
// event loop during waits; this includes the audit write and the writes that finish the attempt.
export type McpReadPorts = {
  authorizations: McpAuthorizationReader
  grants: GrantReader
  operations: Pick<OperationReader, "find">
  audit: AuditLog
  attempts: McpAttemptLog
}

// The connection was lost, or did not answer in time, after COMMIT was sent. Any other rejection of
// `run` means that nothing was committed.
export class CommitUncertainError extends Error {}

export type McpReadUnitOfWork = {
  // Acquiring the connection, starting, committing and rolling back must not block the event loop.
  // A Promise around synchronous I/O or a long computation does not meet this contract: the alarm
  // cannot run until the event loop resumes, and an audit wait unique to a hidden target can show.
  // The implementation stops the transaction in the database when the budget ends, and releases the
  // connection. Callers stop waiting on their own, and never take that for a cancellation.
  run: <T>(work: (ports: McpReadPorts) => Promise<T>, limits: { budgetMs: number }) => Promise<T>
}

// Fixed codes and internal IDs only, without errors: their messages carry SQL and parameters. An
// attempt that was not opened also has its ID, because it may have been written without an answer.
export type McpReadAlert = {
  code:
    | "discovery-failed"
    | "attempt-not-opened"
    | "read-failed"
    | "read-late"
    | "commit-uncertain"
    | "attempt-not-finished"
    | "authority-not-confirmed"
    | "answer-late"
    | "closed-with-work"
  attemptId: string | null
}

// Called on the way to an answer, so it only stores the alert: it neither waits nor calls the
// destination, also when it is full. Otherwise a slow destination would tell in the time of the
// answer that the audit entry of another holder's operation failed.
export type McpAlertQueue = { offer: (alert: McpReadAlert) => void }

// What did not fit. The IDs of the attempts follow their time (UUID v7), so the interval leads to
// their rows. Null when none of the alerts had an attempt.
export type McpAlertOverflow = { dropped: number; from: string | null; to: string | null }

// Whoever delivers the alerts takes them at its own pace, and never on the way to an answer. A
// destination that blocks needs its own thread or process: this one shares the event loop.
export const createAlertQueue = (capacity: number) => {
  let alerts: McpReadAlert[] = []
  let overflow: McpAlertOverflow | null = null
  return {
    offer: (alert: McpReadAlert): void => {
      if (alerts.length < capacity) {
        alerts.push(alert)
        return
      }
      const { dropped, from, to } = overflow ?? { dropped: 0, from: null, to: null }
      const id = alert.attemptId
      overflow = {
        dropped: dropped + 1,
        from: id !== null && (from === null || id < from) ? id : from,
        to: id !== null && (to === null || id > to) ? id : to,
      }
    },
    // Empties the queue.
    take: (): { alerts: McpReadAlert[]; overflow: McpAlertOverflow | null } => {
      const taken = { alerts, overflow }
      alerts = []
      overflow = null
      return taken
    },
  }
}
