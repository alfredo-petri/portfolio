import { EventEmitter } from "node:events"

import pg from "pg"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createBoundedTransactions } from "./admin-context-store.ts"

const ENDED = "the admin context transaction is not open"
const begin = (ms: number) =>
  "begin isolation level repeatable read; " +
  `set local transaction_timeout = 0; set local transaction_timeout = ${ms}`

type Sent = { text: string; query_timeout?: number }

// A pool of fake clients that records what reaches each connection and how it is given back.
const fakePool = ({
  connect = async () => {},
  answer = async () => {},
  commitTag = "COMMIT",
}: {
  connect?: () => Promise<void>
  answer?: (text: string) => Promise<void>
  commitTag?: string
} = {}) => {
  const clients: { sent: Sent[]; releases: unknown[] }[] = []
  const connections: EventEmitter[] = []
  const pool = {
    connect: async () => {
      await connect()
      const client = { sent: [] as Sent[], releases: [] as unknown[] }
      clients.push(client)
      const connection = Object.assign(new EventEmitter(), {
        query: async (config: Sent) => {
          client.sent.push(config)
          await answer(config.text)
          return {
            command: config.text === "commit" ? commitTag : "SELECT",
            rows: [{ client: clients.indexOf(client) }],
          }
        },
        release: (broken?: unknown) => void client.releases.push(broken),
      })
      connections.push(connection)
      return connection
    },
  } as unknown as pg.Pool
  const texts = (index = 0) => clients[index]?.sent.map(({ text }) => text)
  return { clients, connections, texts, ...createBoundedTransactions(pool) }
}

describe("bounded transactions of the admin context", () => {
  let now = 0
  beforeEach(() => {
    now = 5_000
    vi.spyOn(performance, "now").mockImplementation(() => now)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("takes no connection for work that reads nothing", async () => {
    const { clients, run } = fakePool()

    expect(await run(async () => "anonymous")).toBe("anonymous")

    expect(clients).toEqual([])
  })

  it("sets one server limit and gives each statement what is left of the budget", async () => {
    const { clients, texts, query, run } = fakePool()

    await run(async () => {
      now += 100
      await query({ text: "select 1" })
      now += 300
      await query({ text: "select 2" })
      now += 200
    })

    // 900 ms are left, and 200 of them are kept for the confirmation of the limit.
    expect(texts()).toEqual([begin(700), "select 1", "select 2", "commit"])
    // The opening gets only those 200 ms. Once admitted, the client waits a little longer than the
    // server, which ends the transaction first.
    expect(clients[0]?.sent.map((sent) => sent.query_timeout)).toEqual([200, 1_400, 1_100, 900])
    expect(clients[0]?.releases).toEqual([false])
  })

  it.each([
    { queue: 0, confirmation: 199, limit: 800, admitted: true },
    { queue: 0, confirmation: 200, limit: 800, admitted: false },
    { queue: 700, confirmation: 199, limit: 100, admitted: true },
    { queue: 700, confirmation: 200, limit: 100, admitted: false },
  ])(
    "admits work only if the server limit ends within the budget: $queue + $confirmation ms",
    async ({ queue, confirmation, limit, admitted }) => {
      const { clients, texts, query, run } = fakePool({
        connect: async () => {
          now += queue
        },
        answer: async (text) => {
          if (text.startsWith("begin")) now += confirmation
        },
      })

      const outcome = await run(() => query({ text: "select 1" })).catch((error: unknown) => error)

      expect(texts()).toEqual([begin(limit), ...(admitted ? ["select 1", "commit"] : [])])
      expect(clients[0]?.sent[0]?.query_timeout).toBe(200)
      expect(outcome).toMatchObject(
        admitted ? { command: "SELECT" } : { reason: "admission_failed" }
      )
      expect(clients[0]?.releases).toEqual([!admitted])
    }
  )

  it("resolves only after the commit", async () => {
    let commit = () => {}
    const { texts, query, run } = fakePool({
      answer: (text) =>
        text === "commit"
          ? new Promise((resolve) => {
              commit = resolve
            })
          : Promise.resolve(),
    })
    let settled = false

    const running = run(() => query({ text: "select 1" })).then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(texts()?.at(-1)).toBe("commit"))
    expect(settled).toBe(false)

    commit()
    await running
    expect(settled).toBe(true)
  })

  it.each([800, 1_000, 1_900])("returns without SQL a connection of %i ms", async (queue) => {
    const { clients, query, run } = fakePool({
      connect: async () => {
        now += queue
      },
    })

    await expect(run(() => query({ text: "select 1" }))).rejects.toMatchObject({
      event: "admin-context.unavailable",
      reason: "admission_failed",
    })

    expect(clients).toEqual([{ sent: [], releases: [undefined] }])
  })

  it("tells a pool that gives no connection, even when the caller wraps the failure", async () => {
    const { clients, query, run } = fakePool({
      connect: async () => {
        throw new Error("timeout exceeded when trying to connect")
      },
    })
    const work = () =>
      query({ text: "select 1" }).catch((cause: unknown) => {
        throw new Error("wrapped", { cause })
      })

    await expect(run(work)).rejects.toMatchObject({ reason: "admission_failed" })

    expect(clients).toEqual([])
  })

  it("closes the connection once when the transaction does not begin", async () => {
    const failure = new Error("refused")
    const { clients, texts, query, run } = fakePool({
      answer: async () => {
        throw failure
      },
    })

    await expect(run(() => query({ text: "select 1" }))).rejects.toMatchObject({
      reason: "admission_failed",
      cause: failure,
    })

    expect(texts()).toEqual([begin(800)])
    expect(clients[0]?.releases).toEqual([true])
  })

  it("closes the connection once and sends nothing else when a statement fails", async () => {
    const failure = new Error("refused")
    const { clients, texts, query, run } = fakePool({
      answer: async (text) => {
        if (text === "select 1") throw failure
      },
    })

    await expect(run(() => query({ text: "select 1" }))).rejects.toBe(failure)

    expect(texts()).toEqual([begin(800), "select 1"])
    expect(clients[0]?.releases).toEqual([true])
  })

  it("survives the error event of a connection in use and leaves no listener behind", async () => {
    const { clients, connections, query, run } = fakePool()

    await run(async () => {
      await query({ text: "select 1" })
      connections[0]?.emit("error", new Error("terminating connection"))
    })

    expect(connections[0]?.listenerCount("error")).toBe(0)
    expect(clients[0]?.releases).toEqual([false])
  })

  it("closes the connection when the work fails after its statements", async () => {
    const failure = new Error("not a database failure")
    const { clients, texts, query, run } = fakePool()

    await expect(
      run(async () => {
        await query({ text: "select 1" })
        throw failure
      })
    ).rejects.toBe(failure)

    expect(texts()?.at(-1)).toBe("select 1")
    expect(clients[0]?.releases).toEqual([true])
  })

  it("sends no statement and no commit once the budget is spent", async () => {
    const { clients, texts, query, run } = fakePool()

    await expect(
      run(async () => {
        await query({ text: "select 1" })
        now += 1_000
        await query({ text: "select 2" })
      })
    ).rejects.toThrow("deadline")
    await expect(
      run(async () => {
        await query({ text: "select 3" })
        now += 1_000
      })
    ).rejects.toThrow("deadline")

    expect(texts(0)?.at(-1)).toBe("select 1")
    expect(texts(1)?.at(-1)).toBe("select 3")
    expect(clients.map(({ releases }) => releases)).toEqual([[true], [true]])
  })

  it("tells a refused commit from one that the server did not confirm", async () => {
    const refusal = Object.assign(new pg.DatabaseError("failure at commit", 0, "error"), {
      severity: "ERROR",
    })
    const silence = new Error("Query read timeout")
    const commitFailingWith = async (failure: Error) => {
      const { clients, query, run } = fakePool({
        answer: async (text) => {
          if (text === "commit") throw failure
        },
      })
      const error = await run(() => query({ text: "select 1" })).catch((cause: unknown) => cause)
      expect(clients[0]?.releases).toEqual([true])
      return error
    }

    expect(await commitFailingWith(refusal)).toBe(refusal)
    expect(await commitFailingWith(silence)).toMatchObject({
      reason: "commit_unconfirmed",
      cause: silence,
    })
  })

  it("gives no result when the server answers the commit with a rollback", async () => {
    const { clients, query, run } = fakePool({ commitTag: "ROLLBACK" })

    await expect(run(() => query({ text: "select 1" }))).rejects.toThrow("rolled back")

    expect(clients[0]?.releases).toEqual([true])
  })

  it("does not commit after a statement answered too late", async () => {
    const { clients, texts, query, run } = fakePool({
      answer: async (text) => {
        if (text === "select 1") now += 1_000
      },
    })

    await expect(run(() => query({ text: "select 1" }))).rejects.toThrow("deadline")

    expect(texts()).not.toContain("commit")
    expect(clients[0]?.releases).toEqual([true])
  })

  it("keeps the result of a commit confirmed late: it is known to be stored", async () => {
    const { clients, query, run } = fakePool({
      answer: async (text) => {
        if (text === "commit") now += 1_200
      },
    })

    await expect(run(() => query({ text: "select 1" }))).resolves.toMatchObject({
      command: "SELECT",
    })

    expect(clients[0]?.releases).toEqual([false])
  })

  it("keeps concurrent transactions on their own connections", async () => {
    const { clients, query, run } = fakePool()
    const read = (name: string) =>
      run(async () => {
        const first = await query({ text: `${name} 1` })
        const second = await query({ text: `${name} 2` })
        return [first.rows, second.rows]
      })

    const [a, b] = await Promise.all([read("a"), read("b")])

    expect(a[0]).toEqual(a[1])
    expect(b[0]).toEqual(b[1])
    expect(a).not.toEqual(b)
    for (const { sent } of clients) {
      const names = sent.map(({ text }) => text).filter((text) => /^[ab] /.test(text))
      expect(new Set(names.map((text) => text[0])).size).toBe(1)
      expect(names).toHaveLength(2)
    }
  })

  it("refuses a statement outside a transaction or after its end", async () => {
    const { clients, texts, query, run } = fakePool()
    let finish = () => {}
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    let late: Promise<unknown> | undefined

    await expect(query({ text: "select 1" })).rejects.toThrow(ENDED)
    expect(clients).toEqual([])

    await run(async () => {
      await query({ text: "select 1" })
      late = finished.then(() => query({ text: "select late" })).catch((error: unknown) => error)
    })
    finish()

    expect(await late).toMatchObject({ message: ENDED })
    expect(clients).toHaveLength(1)
    expect(texts()).not.toContain("select late")
    expect(clients[0]?.releases).toEqual([false])
  })

  it("does not send a statement left behind when the work ends", async () => {
    const { clients, texts, query, run } = fakePool({
      connect: () => new Promise((resolve) => setTimeout(resolve, 5)),
    })
    let left: Promise<unknown> | undefined

    await run(async () => {
      left = query({ text: "select left" }).catch((error: unknown) => error)
    })

    expect(await left).toMatchObject({ reason: "admission_failed" })
    expect(texts()).not.toContain("select left")
    expect(clients.map(({ releases }) => releases)).toEqual([[undefined]])
  })
})
