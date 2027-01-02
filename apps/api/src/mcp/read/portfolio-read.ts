import {
  ERASE_ACTION,
  readContactOperation,
  type ContactMessageRepository,
} from "@portfolio/contact"
import {
  actorKey,
  canonicalUuid,
  uuidv7,
  type AuditEntry,
  type Clock,
} from "@portfolio/shared-kernel"

import {
  AuthorityLostError,
  readAuthority,
  type Authority,
  type LostAuthority,
  type McpBoundary,
  type McpIdentity,
} from "./authorization.ts"
import { visibleTools, type ContactOperationOutput, type McpTool } from "./catalog.ts"
import {
  ADMITTED_BY_MS,
  CONFIRMED_BY_MS,
  FINISHED_BY_MS,
  HIDDEN_ANSWER_AT_MS,
  LATE_FINISH_BUDGET_MS,
  READ_BY_MS,
  type MonotonicTimer,
} from "./deadlines.ts"
import {
  CommitUncertainError,
  type McpAlertQueue,
  type McpAttempt,
  type McpAttemptOutcome,
  type McpReadAlert,
  type McpReadPorts,
  type McpReadUnitOfWork,
  type McpRelease,
} from "./ports.ts"

export type McpDiscovery = {
  // From server authentication, outside the tool arguments. Never supplied by the client.
  reference: string
  identity: McpIdentity
  // When the transport received the request, on the injected timer.
  startedAt: number
}

export type McpToolCall = McpDiscovery & {
  name: string
  // As the client sent them.
  arguments: unknown
  traceId: string | null
}

export type McpRefusal =
  | { kind: "failed"; code: "forbidden" }
  // Hidden and unknown tools are the same.
  | { kind: "tool-unavailable" }
  | { kind: "unauthenticated" }

export type McpUnavailable = { kind: "failed"; code: "unavailable" }

export type McpToolList =
  | { kind: "listed"; tools: readonly McpTool[] }
  | McpRefusal
  | McpUnavailable

export type McpToolResult =
  | { kind: "succeeded"; output: ContactOperationOutput }
  | { kind: "failed"; code: "not_found" }
  | { kind: "invalid-arguments" }
  | McpRefusal
  | McpUnavailable

export type PortfolioReadDeps = {
  unitOfWork: McpReadUnitOfWork
  clock: Clock
  timer: MonotonicTimer
  // From the configuration of the server, never from the request.
  boundary: McpBoundary
  alerts: McpAlertQueue
}

// `at` is when it ended, on the injected timer.
type Ended<T> = { at: number } & ({ state: "done"; value: T } | { state: "failed"; error: unknown })
type Stage<T> = Ended<T> | { state: "late"; ended: Promise<Ended<T>> } | { state: "not-started" }

// A confirmed decision that still depends on the time at the public return.
type AnswerAt<T> = (now: Date) => T

// Keeps the authenticated identity for the transactions after admission.
type Admitted = { attempt: McpAttempt; tool: McpTool; identity: McpIdentity }
type AdmissionRefusal = {
  kind: "admission-refused"
  answer: McpRefusal | AnswerAt<McpToolResult>
}
type Admission = ({ kind: "admitted" } & Admitted) | AdmissionRefusal

// Known before the attempt is written, so that it can be found if the commit has no answer.
type Opening = { id: string; startedAt: Date; attempt: McpAttempt | null }

// What the read already knows, even if its transaction fails afterwards. `inTime` is set once, when
// the lookup ends and the same way for every operation: what the records take later does not change it.
type Finding = {
  hidden: boolean
  inTime: boolean
  authority: Authority | null
  // An observation under lock, before rollback. It does not say how the transaction ended.
  unauthenticatedAt: number | null
}

const UNAVAILABLE: McpUnavailable = { kind: "failed", code: "unavailable" }
const NOT_FOUND: McpToolResult = { kind: "failed", code: "not_found" }

const refuse = async (): Promise<never> => {
  throw new Error("The MCP read unit only finds operations")
}

// The unit of P2 also carries messages and the lock of the worker; here they do not work.
const noMessages: ContactMessageRepository = {
  insert: refuse,
  findCurrent: refuse,
  erase: refuse,
  listVisible: refuse,
}

const refusalOf = (lost: LostAuthority): McpRefusal =>
  lost === "forbidden" ? { kind: "failed", code: "forbidden" } : { kind: lost }

const refuseAdmission = (expiresAt: number, allowsAt?: AnswerAt<boolean>): AdmissionRefusal => ({
  kind: "admission-refused",
  answer: (now) => {
    if (now.getTime() >= expiresAt) return refusalOf("unauthenticated")
    return { kind: allowsAt?.(now) ? "invalid-arguments" : "tool-unavailable" }
  },
})

const lossFrom = (assertAuthority: () => void): LostAuthority | null => {
  try {
    assertAuthority()
    return null
  } catch (error) {
    if (error instanceof AuthorityLostError) return error.lost
    throw error
  }
}

// A refusal never turns into a permission, and a graver loss never hides behind another one.
const GRAVITY: Record<LostAuthority, number> = {
  unauthenticated: 2,
  "tool-unavailable": 1,
  forbidden: 0,
}
const gravest = (left: LostAuthority | null, right: LostAuthority): LostAuthority =>
  left && GRAVITY[left] > GRAVITY[right] ? left : right

const assertScope = ({ authorization }: Authority, tool: McpTool): void => {
  if (!authorization.scopes.includes(tool.scope)) throw new AuthorityLostError("tool-unavailable")
}

// The denials that P2 answers as a missing operation.
const isHiddenDenial = ({ decision, reason }: AuditEntry): boolean =>
  decision === "denied" && (reason === "not_owner" || reason === "organization_mismatch")

const outcomeOf = (ended: Ended<unknown>): McpAttemptOutcome => {
  if (ended.state === "done") return "completed"
  if (ended.error instanceof AuthorityLostError) return "refused"
  return ended.error instanceof CommitUncertainError ? "uncertain" : "failed"
}

export const createPortfolioRead = ({
  unitOfWork,
  clock,
  timer,
  boundary,
  alerts,
}: PortfolioReadDeps) => {
  const inProgress = new Set<Promise<unknown>>()
  let closing = false
  // The limit of the shutdown, on the timer, and whether some work only ended at it or later.
  let cutAt = Infinity
  let overran = false

  const track = <T>(work: Promise<T>): Promise<T> => {
    const forget = () => {
      inProgress.delete(work)
      if (timer.now() >= cutAt) overran = true
    }
    inProgress.add(work)
    work.then(forget, forget)
    return work
  }

  const alert = (code: McpReadAlert["code"], attemptId: string | null) => {
    try {
      alerts.offer({ code, attemptId })
    } catch {
      // An alert that fails cannot change an answer.
    }
  }

  const firstStage = (
    { reference, identity }: McpDiscovery,
    until: number,
    event: McpReadAlert
  ) => {
    let unauthenticated = false
    let expectedRefusal: AuthorityLostError | undefined
    let alerted = false
    const inTime = () => timer.now() < Math.min(until, cutAt)
    const assertInTime = () => {
      if (!inTime()) throw new Error("The first authority check ran out of time")
    }
    const alertFailure = () => {
      if (alerted) return
      alerted = true
      alert(event.code, event.attemptId)
    }
    return {
      until,
      assertInTime,
      alertFailure,
      acquire: (ports: McpReadPorts) =>
        readAuthority(ports, {
          reference,
          identity,
          boundary,
          clock,
          assertInTime,
          onUnauthenticated: (refusal) => {
            if (!inTime()) return
            unauthenticated = true
            expectedRefusal = refusal
          },
        }),
      refusalAfter: (error: unknown): McpRefusal | null => {
        if (!unauthenticated) return null
        // A replaced refusal or a failed port still needs the stage's technical alert.
        if (!expectedRefusal || error !== expectedRefusal) alertFailure()
        return refusalOf("unauthenticated")
      },
    }
  }
  type FirstStage = ReturnType<typeof firstStage>

  const waitUntil = async <T>(work: Promise<T>, until: number): Promise<T | null> => {
    const alarm = timer.alarm(until)
    try {
      return await Promise.race([work, alarm.reached.then(() => null)])
    } finally {
      alarm.cancel()
    }
  }

  // Stops waiting at the instant. The transaction goes on, and `ended` tells how it really ended. The
  // timer decides what is late, not which callback ran first: a busy process delays the alarm.
  const runUntil = async <T>(
    until: number,
    work: (ports: McpReadPorts) => Promise<T>
  ): Promise<Stage<T>> => {
    const now = timer.now()
    if (now >= Math.min(until, cutAt)) return { state: "not-started" }
    const budgetMs = until - now
    const run = async () =>
      unitOfWork.run(
        async (ports) => {
          // The connection may only arrive now, and the limit of the shutdown be set since.
          if (timer.now() >= Math.min(until, cutAt)) throw new Error("The connection came too late")
          return work(ports)
        },
        { budgetMs }
      )
    const ended = track(
      run().then(
        (value): Ended<T> => ({ state: "done", value, at: timer.now() }),
        (error: unknown): Ended<T> => ({ state: "failed", error, at: timer.now() })
      )
    )
    const alarm = timer.alarm(until)
    try {
      const first = await Promise.race([ended, alarm.reached.then(() => null)])
      return first && first.at < until ? first : { state: "late", ended }
    } finally {
      alarm.cancel()
    }
  }

  // The transaction is started once. Its own budget may differ from the confirmation deadline.
  const writeOutcome = (
    { organizationId, id }: McpAttempt,
    outcome: McpAttemptOutcome,
    until: number
  ): Promise<Stage<void>> =>
    runUntil(until, ({ attempts }) => attempts.finish(organizationId, id, outcome))

  const finish = async (
    attempt: McpAttempt,
    outcome: McpAttemptOutcome,
    until: number
  ): Promise<boolean> => {
    const stage = await writeOutcome(attempt, outcome, until)
    if (stage.state === "done") return true
    alert("attempt-not-finished", attempt.id)
    return false
  }

  const readToolAuthority = async (
    ports: McpReadPorts,
    reference: string,
    { tool, identity }: Admitted,
    onUnauthenticated?: () => void
  ): Promise<Authority> => {
    const authority = await readAuthority(ports, {
      reference,
      identity,
      boundary,
      clock,
      onUnauthenticated,
    })
    assertScope(authority, tool)
    return authority
  }

  // Records under the locks whether the state may leave, and by which grant. A write may wait, and the
  // grant that it names expire meanwhile while another one still allows: it is corrected once. What is
  // lost by then is recorded as refused, which is final. What is late or not settled is undone with
  // the transaction. What was already lost when the read was committed is refused whatever the
  // authority is now, for the gravest of the losses. Returns what is left to check after the commit,
  // when a withdrawal comes too late and only the time can change something.
  const decideRelease = async (
    ports: McpReadPorts,
    reference: string,
    admitted: Admitted,
    until: number,
    alreadyLost: LostAuthority | null
  ): Promise<AnswerAt<McpRefusal | null>> => {
    const { attempt, tool, identity } = admitted
    const record = async (release: McpRelease): Promise<void> => {
      await ports.attempts.decideRelease(attempt.organizationId, attempt.id, release)
      if (timer.now() >= until) throw new Error("The release ran out of time")
    }
    let authority: Authority | null = null
    try {
      authority = await readAuthority(ports, { reference, identity, boundary, clock })
      assertScope(authority, tool)
      await visibleTools(authority.authorization, authority.access)
      if (alreadyLost) throw new AuthorityLostError(alreadyLost)
      const { stillAllowedBy } = authority
      const chosen = stillAllowedBy()
      await record({ decision: "released", grantId: chosen })
      const current = stillAllowedBy()
      if (current !== chosen) {
        await record({ decision: "released", grantId: current })
        if (stillAllowedBy() !== current) throw new Error("The grant of the release changed again")
      }
      const { expiresAt } = authority
      const allowsAt = authority.snapshotGrants()
      return (now) => {
        if (now.getTime() >= expiresAt) return refusalOf("unauthenticated")
        return allowsAt(now) ? null : refusalOf("forbidden")
      }
    } catch (error) {
      if (!(error instanceof AuthorityLostError)) throw error
      const lost = gravest(alreadyLost, error.lost)
      await record({ decision: "refused", reason: lost })
      // The authorization may expire in this write too. Nothing is graver than that.
      const final = gravest(authority && lossFrom(authority.assertAuthorized), lost)
      if (final !== lost) await record({ decision: "refused", reason: final })
      const expiresAt = authority?.expiresAt
      // Only time can change the reply once this decision is confirmed. The record stays.
      return (now) =>
        refusalOf(
          expiresAt !== undefined && now.getTime() >= expiresAt ? "unauthenticated" : final
        )
    }
  }

  // Asks again for the current authority: a withdrawal may have been confirmed after the read was
  // committed. It neither looks for the operation nor audits it again. A confirmed answer is
  // projected at the public return.
  const confirmAuthority = async (
    reference: string,
    admitted: Admitted,
    until: number,
    { releases, lost }: { releases: boolean; lost: LostAuthority | null }
  ): Promise<AnswerAt<McpRefusal | null> | McpRefusal | McpUnavailable> => {
    const stage = await runUntil(until, async (ports): Promise<AnswerAt<McpRefusal | null>> => {
      if (releases) return decideRelease(ports, reference, admitted, until, lost)
      const { expiresAt } = await readToolAuthority(ports, reference, admitted)
      return (now) => (now.getTime() >= expiresAt ? refusalOf("unauthenticated") : null)
    })
    if (stage.state === "done") return stage.value
    if (stage.state === "failed" && stage.error instanceof AuthorityLostError) {
      return refusalOf(stage.error.lost)
    }
    alert("authority-not-confirmed", admitted.attempt.id)
    return UNAVAILABLE
  }

  const admit = async (
    ports: McpReadPorts,
    call: McpToolCall,
    opening: Opening,
    first: FirstStage
  ): Promise<Admission> => {
    const { authorization, access, expiresAt, snapshotGrants } = await first.acquire(ports)
    const { id, organizationId, userId, clientId } = authorization
    const tools = await visibleTools(authorization, access)
    first.assertInTime()
    const tool = tools.find(({ name }) => name === call.name)
    if (!tool) return refuseAdmission(expiresAt)
    const input = tool.input.safeParse(call.arguments)
    if (!input.success) return refuseAdmission(expiresAt, snapshotGrants())

    const attempt: McpAttempt = {
      id: opening.id,
      organizationId,
      actorKey: actorKey({ type: "user", userId }),
      clientId,
      authorizationId: id,
      tool: tool.name,
      contract: tool.contract,
      // The form that P2 looks for and audits.
      requestedOperationId: canonicalUuid(input.data.operationId) ?? input.data.operationId,
      traceId: call.traceId,
      startedAt: opening.startedAt,
    }
    first.assertInTime()
    opening.attempt = attempt
    await ports.attempts.open(attempt)
    return { kind: "admitted", attempt, tool, identity: call.identity }
  }

  const read = async (
    ports: McpReadPorts,
    reference: string,
    admitted: Admitted,
    until: number,
    finding: Finding
  ): Promise<McpToolResult> => {
    const authority = await readToolAuthority(ports, reference, admitted, () => {
      finding.unauthenticatedAt ??= timer.now()
    })
    finding.authority = authority
    const { attempt } = admitted
    const { authorization, access } = authority
    // Before the lookup, so that its failure is the same for every operation. Check after the wait.
    await authority.checkWait(() => ports.attempts.markRead(attempt.organizationId, attempt.id))

    const result = await readContactOperation({
      unitOfWork: {
        run: (work) =>
          work({
            messages: noMessages,
            operations: {
              find: async (organizationId, id) => {
                // The transaction may go on after its answer, but never to start the lookup. One that
                // started in time ends, and is recorded as it ended.
                if (timer.now() >= until) throw new Error("The read ran out of time")
                // Check under the same lock at dispatch, and again after the lookup's wait.
                authority.assertAuthorized()
                const operation = await authority.checkWait(() =>
                  ports.operations.find(organizationId, id)
                )
                finding.inTime = timer.now() < until
                // This contract only knows erasures: any other action stays closed.
                if (operation && operation.action !== ERASE_ACTION) finding.hidden = true
                return operation
              },
              lockForExecution: refuse,
            },
            access,
            audit: {
              record: (entry) => {
                // Before the write, whose failure must not tell this operation from a missing one.
                if (isHiddenDenial(entry)) finding.hidden = true
                return ports.audit.record(entry)
              },
            },
          }),
      },
      clock,
    })({
      organizationId: authorization.organizationId,
      actor: { type: "user", userId: authorization.userId },
      operationId: attempt.requestedOperationId,
      traceId: attempt.traceId,
    })
    if (result.kind === "not-found") finding.hidden = true
    if (result.kind === "found") {
      // Of the decision that P2 audited, not of a later one.
      await ports.attempts.markAllowed(attempt.organizationId, attempt.id, authority.allowedBy())
    }
    if (finding.hidden || result.kind === "not-found") return NOT_FOUND
    if (result.kind === "denied") return { kind: "failed", code: "forbidden" }

    // P2 has decided and audited this read: what is lost since then only refuses its release, and does
    // not undo it.
    const { id, status, completedAt } = result.operation
    return {
      kind: "succeeded",
      output: {
        id,
        action: ERASE_ACTION,
        status,
        completedAt: completedAt ? completedAt.toISOString() : null,
      },
    }
  }

  const answerCall = async (
    call: McpToolCall,
    start: number,
    opening: Opening,
    first: FirstStage
  ): Promise<McpToolResult | AdmissionRefusal | AnswerAt<McpToolResult>> => {
    const admission = await runUntil(first.until, (ports) => admit(ports, call, opening, first))
    if (admission.state === "failed") {
      const refusal = first.refusalAfter(admission.error)
      if (refusal) return { kind: "admission-refused", answer: refusal }
    }
    if (admission.state !== "done") {
      first.alertFailure()
      if (admission.state !== "not-started") {
        // Reconcile a possibly written row once. The opening alert covers this cleanup.
        const ending: Promise<Ended<Admission>> =
          admission.state === "late" ? admission.ended : Promise.resolve(admission)
        void track(
          ending.then((ended) => {
            const written = ended.state === "done" || ended.error instanceof CommitUncertainError
            if (!written || !opening.attempt) return
            return writeOutcome(opening.attempt, "failed", timer.now() + LATE_FINISH_BUDGET_MS)
          })
        )
      }
      return UNAVAILABLE
    }
    if (admission.value.kind === "admission-refused") return admission.value
    const admitted = admission.value
    const { attempt } = admitted

    const finding: Finding = {
      hidden: false,
      inTime: false,
      authority: null,
      unauthenticatedAt: null,
    }
    const readBy = start + READ_BY_MS
    const finishBy = start + FINISHED_BY_MS
    const stage = await runUntil(readBy, (ports) =>
      read(ports, call.reference, admitted, readBy, finding)
    )
    // A late transaction may still change what it found. What was only found at the limit is not an
    // answer, even if a busy process got here before its alarm.
    const hidden = finding.hidden && finding.inTime
    const { authority, unauthenticatedAt } = finding
    const lostAuthentication = unauthenticatedAt !== null && unauthenticatedAt < readBy

    let result: McpToolResult = UNAVAILABLE
    let lost: LostAuthority | null = null
    let finished = false
    if (stage.state === "late") {
      alert("read-late", attempt.id)
      const reconciliation = track(
        stage.ended.then((ended) => {
          const outcome = outcomeOf(ended)
          if (outcome === "uncertain") {
            alert("commit-uncertain", attempt.id)
          } else if (outcome === "failed" && finding.unauthenticatedAt !== null) {
            alert("read-failed", attempt.id)
          }
          return writeOutcome(attempt, outcome, timer.now() + LATE_FINISH_BUDGET_MS)
        })
      )
      // Report an unconfirmed outcome even if the read is still open. The reconciliation keeps
      // running; neither the deadline nor a later failure of its write triggers a second alert.
      void track(
        waitUntil(reconciliation, finishBy).then((record) => {
          if (record?.state !== "done" || record.at >= finishBy) {
            alert("attempt-not-finished", attempt.id)
          }
        })
      )
    } else {
      let outcome = stage.state === "not-started" ? "failed" : outcomeOf(stage)
      if (stage.state === "done") {
        // The read stays, and what was lost since its decision, also in its commit, refuses its release.
        result = stage.value
        if (result.kind === "succeeded" && authority) lost = lossFrom(authority.stillAllowedBy)
        if (lost) outcome = "refused"
      } else if (
        stage.state === "failed" &&
        stage.error instanceof AuthorityLostError &&
        // It would confirm the operation, and the audit entry that P2 requires was undone.
        stage.error.lost !== "forbidden"
      ) {
        result = refusalOf(stage.error.lost)
      } else {
        alert(outcome === "uncertain" ? "commit-uncertain" : "read-failed", attempt.id)
      }
      const recording = finish(attempt, outcome, finishBy)
      // The confirmed loss can be returned within the read budget, even if recording takes longer.
      finished =
        lostAuthentication && !hidden
          ? (await waitUntil(track(recording), readBy)) === true
          : await recording
    }

    if (hidden) {
      // Decided with the authority under its lock, and it releases nothing. What is lost afterwards
      // does not change it: the records of one may hold that lock for longer than those of the other,
      // and the answer would tell them apart. The next request authenticates again.
      await timer.alarm(start + HIDDEN_ANSWER_AT_MS).reached
      return NOT_FOUND
    }
    if (lostAuthentication) {
      return refusalOf("unauthenticated")
    }
    if (result.kind === "unauthenticated" || result.kind === "tool-unavailable") return result
    // Not even a denial is confirmed to the holder without all of its records.
    if (!finished || result === UNAVAILABLE) return UNAVAILABLE
    const change = await confirmAuthority(call.reference, admitted, start + CONFIRMED_BY_MS, {
      releases: result.kind === "succeeded",
      lost,
    })
    return typeof change === "function" ? (now) => change(now) ?? result : change
  }

  const answerList = async (first: FirstStage): Promise<McpToolList | AnswerAt<McpToolList>> => {
    const stage = await runUntil(
      first.until,
      async (ports): Promise<AnswerAt<McpToolList>> => {
        const authority = await first.acquire(ports)
        const tools = await visibleTools(authority.authorization, authority.access)
        first.assertInTime()
        const { expiresAt } = authority
        const allowsAt = authority.snapshotGrants()
        return (now) => {
          if (now.getTime() >= expiresAt) return refusalOf("unauthenticated")
          return { kind: "listed", tools: allowsAt(now) ? tools : [] }
        }
      }
    )
    if (stage.state === "done") return stage.value
    if (stage.state === "failed") {
      const refusal = first.refusalAfter(stage.error)
      if (refusal) return refusal
    }
    first.alertFailure()
    return UNAVAILABLE
  }

  // Check the deadline at the public return. Only answers that depend on time sample the wall clock.
  const answerBefore = <T>(
    answer: () => T,
    until: number,
    onLate?: () => void
  ): T | McpUnavailable => {
    if (timer.now() < until) {
      const result = answer()
      if (timer.now() < until) return result
    }
    onLate?.()
    return UNAVAILABLE
  }

  return {
    listTools: async (discovery: McpDiscovery): Promise<McpToolList> => {
      if (closing) return UNAVAILABLE
      const { identity } = discovery
      const start = Math.min(discovery.startedAt, timer.now())
      const admitBy = start + ADMITTED_BY_MS
      if (!identity) return answerBefore(() => refusalOf("unauthenticated"), admitBy)
      const request = { ...discovery, identity: { ...identity } }
      const first = firstStage(request, admitBy, { code: "discovery-failed", attemptId: null })
      const result = await track(answerList(first))
      if (result === UNAVAILABLE) return result
      return answerBefore(
        () => (typeof result === "function" ? result(clock.now()) : result),
        admitBy,
        first.alertFailure
      )
    },
    callTool: async (call: McpToolCall): Promise<McpToolResult> => {
      if (closing) return UNAVAILABLE
      const { identity } = call
      const start = Math.min(call.startedAt, timer.now())
      const admitBy = start + ADMITTED_BY_MS
      if (!identity) return answerBefore(() => refusalOf("unauthenticated"), admitBy)
      const request = { ...call, identity: { ...identity } }
      const startedAt = clock.now()
      const opening: Opening = { id: uuidv7(startedAt.getTime()), startedAt, attempt: null }
      const first = firstStage(request, admitBy, {
        code: "attempt-not-opened",
        attemptId: opening.id,
      })
      const result = await track(answerCall(request, start, opening, first))
      if (typeof result === "function") {
        return answerBefore(() => result(clock.now()), start + CONFIRMED_BY_MS, () =>
          alert("answer-late", opening.id)
        )
      }
      if (result.kind === "admission-refused") {
        const { answer } = result
        return answerBefore(
          () => (typeof answer === "function" ? answer(clock.now()) : answer),
          admitBy,
          first.alertFailure
        )
      }
      return result
    },
    // Refuses new calls and waits for the others and for what they left recording. False when the
    // limit came first: no transaction starts after it, nor with a connection that arrives later, not
    // even to finish an attempt, and those attempts stay pending for the reconciliation. The ones
    // that already started go on.
    close: async (limitMs: number): Promise<boolean> => {
      closing = true
      cutAt = Math.min(cutAt, timer.now() + limitMs)
      const alarm = timer.alarm(cutAt)
      let expired = false
      const limit = alarm.reached.then(() => {
        expired = true
      })
      while (inProgress.size > 0 && !expired) {
        await Promise.race([Promise.allSettled([...inProgress]), limit])
      }
      alarm.cancel()
      // A busy process may end the last work after the limit and before its alarm rings.
      if (inProgress.size === 0 && !overran) return true
      alert("closed-with-work", null)
      return false
    },
  }
}
