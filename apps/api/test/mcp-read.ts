import { createAccessPolicy, type AccessGrant, type GrantReader } from "@portfolio/access"
import {
  readContactOperation,
  type ContactMessageRepository,
  type OperationState,
} from "@portfolio/contact"
import type { AuditEntry } from "@portfolio/shared-kernel"

import type { McpAuthorization, McpIdentity } from "../src/mcp/read/authorization.ts"
import type { MonotonicTimer } from "../src/mcp/read/deadlines.ts"
import {
  CommitUncertainError,
  createAlertQueue,
  type McpAttempt,
  type McpAttemptState,
  type McpReadAlert,
  type McpReadUnitOfWork,
  type McpRelease,
} from "../src/mcp/read/ports.ts"
import { createPortfolioRead, type McpToolCall } from "../src/mcp/read/portfolio-read.ts"

export const ORGANIZATION = "0190d5a0-0000-7000-8000-000000000001"
export const OTHER_ORGANIZATION = "0190d5a0-0000-7000-8000-000000000002"
export const OPERATION = "0190d5a0-0000-7000-8000-000000000011"
export const RESOURCE = "https://portfolio.example.com/mcp/portfolio"
export const REFERENCE = "authorization-1"
export const AUTHORIZATION = "0190d5a0-0000-7000-8000-000000000041"
export const GRANT = "0190d5a0-0000-7000-8000-000000000021"
export const OTHER_GRANT = "0190d5a0-0000-7000-8000-000000000022"
export const TOOL = "portfolio_read_contact_operation"
export const NOW = new Date("2026-12-31T12:00:00Z")
export const LATER = new Date("2026-12-31T12:10:00Z")

export const HOLDER_IDENTITY: Readonly<McpIdentity> = {
  id: AUTHORIZATION,
  organizationId: ORGANIZATION,
  userId: "holder",
  clientId: "client-1",
}

export const grantOf = (userId: string, change: Partial<AccessGrant> = {}): AccessGrant => ({
  organizationId: ORGANIZATION,
  id: GRANT,
  userId,
  role: "admin",
  locales: ["pt-BR"],
  expiresAt: null,
  revokedAt: null,
  ...change,
})

export const operationOf = (
  userId: string,
  change: Partial<OperationState> = {}
): OperationState => ({
  id: OPERATION,
  action: "contact-message.erase",
  actorKey: `user:${userId}`,
  resourceId: "0190d5a0-0000-7000-8000-000000000031",
  status: "pending",
  completedAt: null,
  ...change,
})

const refuse = async (): Promise<never> => {
  throw new Error("Reading an operation touched a message")
}
const messages: ContactMessageRepository = {
  insert: refuse,
  findCurrent: refuse,
  erase: refuse,
  listVisible: refuse,
}

// Time that only passes when nothing else can run, so a delay of seconds is exact and immediate.
const createVirtualTime = () => {
  let now = 0
  const alarms = new Set<{ at: number; ring: () => void }>()
  const timer: MonotonicTimer = {
    now: () => now,
    alarm: (at) => {
      let alarm: { at: number; ring: () => void } | undefined
      const reached = new Promise<void>((resolve) => {
        alarm = { at, ring: resolve }
        alarms.add(alarm)
      })
      return { reached, cancel: () => void (alarm && alarms.delete(alarm)) }
    },
  }
  const idle = () => new Promise<void>((resolve) => setImmediate(resolve))
  const ringNext = (): boolean => {
    const [next] = [...alarms].sort((left, right) => left.at - right.at)
    if (!next) return false
    alarms.delete(next)
    now = Math.max(now, next.at)
    next.ring()
    return true
  }
  return {
    timer,
    sleep: (ms: number) => timer.alarm(now + ms).reached,
    // Moves the time without ringing what was due, like a process that was busy.
    advance: (ms: number) => {
      now += ms
    },
    settle: async <T>(work: Promise<T>): Promise<T> => {
      let settled = false
      const mark = () => {
        settled = true
      }
      work.then(mark, mark)
      await idle()
      while (!settled) {
        if (!ringNext()) throw new Error("Nothing left to wait for")
        await idle()
      }
      return work
    },
    // Everything that was left running, until nothing waits for the time.
    drain: async () => {
      await idle()
      while (ringNext()) await idle()
    },
  }
}

export type Step =
  | "connect"
  | "authorization"
  | "grants"
  | "mark"
  | "lookup"
  | "audit"
  | "allow"
  | "open"
  | "finish"
  | "release"
  | "commit"
  | "rollback"
  | "confirmation"

// The real use case and policy of P2 over data in memory. A transaction keeps what it wrote only when
// it commits, and nothing here cancels it: a late answer does not mean that it was undone.
export const setupMcpRead = ({ alertCapacity = 100 }: { alertCapacity?: number } = {}) => {
  const time = createVirtualTime()
  const alerts = createAlertQueue(alertCapacity)
  const authorization: McpAuthorization = {
    ...HOLDER_IDENTITY,
    resource: RESOURCE,
    scopes: ["portfolio:operation:read"],
    expiresAt: LATER,
    revokedAt: null,
  }
  const state = {
    // Moves the date without moving the monotonic time.
    now: NOW,
    authorization,
    grants: [grantOf("holder")],
    operations: new Map([[ORGANIZATION, [operationOf("holder")]]]),
    audit: [] as AuditEntry[],
    attempts: new Map<
      string,
      {
        attempt: McpAttempt
        state: McpAttemptState
        read: boolean
        grantId: string | null
        release: McpRelease | null
      }
    >(),
    // Every alert that was offered, whether or not it fitted in the queue.
    alerts: [] as McpReadAlert[],
    lookups: 0,
    open: 0,
    budgets: [] as { at: number; budgetMs: number }[],
    trail: [] as string[],
    // Hooks run before their step, except "confirmation", after commit. An isolated call starts
    // numbering at 1 (admit, read, finish, release); concurrent calls share that sequence.
    on: {} as Partial<Record<`${Step}:${number}`, () => void | Promise<void>>>,
  }
  let transactions = 0
  let requests = 0
  // The transactions that hold the lock of the authorization, each until its end.
  const holders = new Set<Promise<void>>()
  let withdrawal: Promise<void> | null = null
  const clock = { now: () => new Date(state.now.getTime() + time.timer.now()) }
  type AttemptRow = NonNullable<ReturnType<typeof state.attempts.get>>
  const findAttempt = (organizationId: string, id: string): AttemptRow => {
    const row = state.attempts.get(id)
    if (!row || row.attempt.organizationId !== organizationId) {
      throw new Error("No matching attempt to update")
    }
    return row
  }

  const unitOfWork: McpReadUnitOfWork = {
    run: async (work, { budgetMs }) => {
      const number = (transactions += 1)
      const step = async (name: Step) => {
        await state.on[`${name}:${number}`]?.()
        state.trail.push(`${name}:${number}`)
      }
      state.budgets.push({ at: time.timer.now(), budgetMs })
      state.open += 1
      const effects: (() => void)[] = []
      const checks: (() => void)[] = []
      const update = (
        organizationId: string,
        id: string,
        apply: (row: AttemptRow) => void,
        pending = false
      ) => {
        const row = findAttempt(organizationId, id)
        checks.push(() => {
          if (findAttempt(organizationId, id) !== row || (pending && row.state !== "pending")) {
            throw new Error("The attempt changed before commit")
          }
        })
        effects.push(() => apply(row))
      }
      const end = Promise.withResolvers<void>()
      const unlock = () => {
        holders.delete(end.promise)
        end.resolve()
      }
      let canRollBack = false
      try {
        await step("connect")
        canRollBack = true
        const result = await work({
          authorizations: {
            find: async (reference) => {
              await step("authorization")
              if (reference !== REFERENCE) return null
              // New acquisitions fail alike while withdrawal drains holders and after it commits.
              const closed = withdrawal !== null || state.authorization.revokedAt !== null
              if (closed && !holders.has(end.promise)) return null
              holders.add(end.promise)
              return { ...state.authorization }
            },
          },
          grants: {
            findForUser: async () => {
              await step("grants")
              return state.grants
            },
          },
          operations: {
            find: async (organizationId, id) => {
              state.lookups += 1
              await step("lookup")
              return state.operations.get(organizationId)?.find((row) => row.id === id) ?? null
            },
          },
          audit: {
            record: async (entry) => {
              await step("audit")
              effects.push(() => state.audit.push(entry))
            },
          },
          attempts: {
            open: async (attempt) => {
              await step("open")
              checks.push(() => {
                if (state.attempts.has(attempt.id)) throw new Error("The attempt already exists")
              })
              effects.push(() =>
                state.attempts.set(attempt.id, {
                  attempt,
                  state: "pending",
                  read: false,
                  grantId: null,
                  release: null,
                })
              )
            },
            markRead: async (organizationId, id) => {
              await step("mark")
              update(organizationId, id, (row) => {
                row.read = true
              })
            },
            markAllowed: async (organizationId, id, grantId) => {
              await step("allow")
              update(organizationId, id, (row) => {
                row.grantId = grantId
              })
            },
            finish: async (organizationId, id, outcome) => {
              await step("finish")
              update(
                organizationId,
                id,
                (row) => {
                  row.state = outcome
                },
                true
              )
            },
            decideRelease: async (organizationId, id, release) => {
              await step("release")
              update(organizationId, id, (row) => {
                row.release = release
              })
            },
          },
        })
        await step("commit")
        // Check every write before applying any effect, including the P2 audit entry.
        for (const check of checks) check()
        for (const effect of effects) effect()
        canRollBack = false
        // With the commit, and not with its answer, which may still take time or be lost.
        unlock()
        try {
          await step("confirmation")
        } catch (error) {
          if (error instanceof CommitUncertainError) throw error
          throw new CommitUncertainError("The commit could not be confirmed", { cause: error })
        }
        return result
      } catch (error) {
        // Keep locks and staged writes private until rollback ends. Do not simulate a rollback
        // of an uncertain commit or of a commit that has already taken effect.
        if (canRollBack && !(error instanceof CommitUncertainError)) await step("rollback")
        throw error
      } finally {
        state.open -= 1
        unlock()
      }
    },
  }

  const mcp = createPortfolioRead({
    unitOfWork,
    clock,
    timer: time.timer,
    boundary: { organizationId: ORGANIZATION, resource: RESOURCE },
    alerts: {
      offer: (alert) => {
        state.alerts.push(alert)
        alerts.offer(alert)
      },
    },
  })
  const request = async <T>(run: () => Promise<T>): Promise<T> => {
    if (requests === 0 && state.open === 0) transactions = 0
    requests += 1
    try {
      return await run()
    } finally {
      requests -= 1
    }
  }
  const start = (change: Partial<McpToolCall> = {}) =>
    request(() =>
      mcp.callTool({
        reference: REFERENCE,
        identity: HOLDER_IDENTITY,
        name: TOOL,
        arguments: { operationId: OPERATION },
        traceId: null,
        startedAt: time.timer.now(),
        ...change,
      })
    )
  const policyGrants: GrantReader = { findForUser: async () => state.grants }
  return {
    state,
    mcp,
    alerts,
    start,
    // Simulates an already authenticated, admitted withdrawal. It closes new acquisitions at once
    // and tells when invalidation was confirmed, after the current holders finish.
    withdraw: async (): Promise<number> => {
      const previous = withdrawal
      const committed = Promise.withResolvers<void>()
      withdrawal = committed.promise
      try {
        await Promise.all([previous, ...holders])
        state.authorization.revokedAt ??= clock.now()
        return time.timer.now()
      } finally {
        if (withdrawal === committed.promise) withdrawal = null
        committed.resolve()
      }
    },
    ...time,
    list: (reference = REFERENCE) =>
      time.settle(
        request(() =>
          mcp.listTools({ reference, identity: HOLDER_IDENTITY, startedAt: time.timer.now() })
        )
      ),
    call: (change: Partial<McpToolCall> = {}) => time.settle(start(change)),
    // What GET /v1/admin/operations/{id} runs for the session of the same person.
    readAsAdministrator: () =>
      readContactOperation({
        unitOfWork: {
          run: (work) =>
            work({
              messages,
              operations: {
                find: async (organizationId, id) =>
                  state.operations.get(organizationId)?.find((row) => row.id === id) ?? null,
                lockForExecution: refuse,
              },
              access: createAccessPolicy(policyGrants, clock),
              audit: { record: async (entry) => void state.audit.push(entry) },
            }),
        },
        clock,
      })({
        organizationId: ORGANIZATION,
        actor: { type: "user", userId: "holder" },
        operationId: OPERATION,
        traceId: null,
      }),
  }
}
