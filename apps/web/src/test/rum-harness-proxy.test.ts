import { createServer } from "node:http"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  type BrowserPost,
  installOriginProxy,
  ORIGIN,
  requestSocket,
  startOriginHttpServer,
  startTogether,
  tempSocket,
} from "../../e2e/rum-harness.ts"

const REDIRECTS = [301, 302, 303, 307, 308]
const RUM_PATH = "/rum/v1/traces"
const MESSAGE = '{"text":"olá"}'

type Seen = { method: string | undefined; path: string | undefined; body: string }

/** What is behind the proxies. It keeps what it receives and answers with the current status. */
const startUpstream = () =>
  startTogether(async (defer) => {
    const { socket, cleanup } = tempSocket("rum-proxy-")
    defer(cleanup)
    const state = { status: 200, seen: [] as Seen[] }
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        state.seen.push({ method: request.method, path: request.url, body })
        const location = REDIRECTS.includes(state.status)
          ? { location: "https://example.com/away" }
          : {}
        response.writeHead(state.status, { "x-example": "kept", ...location }).end("the answer")
      })
    })
    await new Promise<void>((resolveListen) => server.listen(socket, () => resolveListen()))
    defer(() => {
      server.close()
      server.closeAllConnections()
    })
    return { socket, state }
  })

let upstream: Awaited<ReturnType<typeof startUpstream>>

beforeEach(async () => {
  upstream = await startUpstream()
})

afterEach(() => upstream.close())

describe("request to a socket", () => {
  it("does not wait for an answer that never comes or never ends", async () => {
    for (const begins of [false, true]) {
      const silent = await startTogether(async (defer) => {
        const { socket, cleanup } = tempSocket("rum-silent-")
        defer(cleanup)
        const server = createServer((_request, response) => {
          if (begins) response.writeHead(200).write("only a part")
        })
        await new Promise<void>((resolveListen) => server.listen(socket, () => resolveListen()))
        defer(() => {
          server.close()
          server.closeAllConnections()
        })
        return { socket }
      })
      try {
        await expect(requestSocket(silent.socket, "/", { timeoutMs: 200 })).rejects.toThrow(
          "no whole answer in 200 ms"
        )
      } finally {
        await silent.close()
      }
    }
  })
})

describe("things that start together", () => {
  it("undoes the ones that had started, last first, when another fails", async () => {
    const undone: string[] = []
    const starting = startTogether((defer) => {
      defer(() => undone.push("first"))
      defer(() => undone.push("second"))
      return Promise.reject(new Error("the third failed"))
    })
    await expect(starting).rejects.toThrow(/^the third failed$/)
    expect(undone).toEqual(["second", "first"])
  })

  it("still undoes the others when one cannot be undone, and says both problems", async () => {
    const undone: string[] = []
    const starting = startTogether((defer) => {
      defer(() => undone.push("first"))
      defer(() => Promise.reject(new Error("the second stayed")))
      return Promise.reject(new Error("the third failed"))
    })
    await expect(starting).rejects.toThrow("the third failed; the second stayed")
    expect(undone).toEqual(["first"])
  })

  it("closes once, also for who asks while it closes", async () => {
    const undone: string[] = []
    const { value, close } = await startTogether((defer) => {
      defer(async () => {
        await new Promise((resolveWait) => setImmediate(resolveWait))
        undone.push("only")
      })
      return Promise.resolve({ value: 1 })
    })
    expect(value).toBe(1)
    const first = close()
    await close()
    expect(undone).toEqual(["only"])
    await first
    await close()
    expect(undone).toEqual(["only"])
  })
})

describe("proxy of the browser context", () => {
  type Context = Parameters<typeof installOriginProxy>[0]
  type Handler = (route: unknown) => Promise<void>

  /** The part of Playwright that the proxy uses, without a browser. */
  const visit = async (method: string, path: string, body?: string, hasGateway = true) => {
    const posts: BrowserPost[] = []
    const outcome: unknown[] = []
    const handlers: Handler[] = []
    const context = {
      route: (_pattern: string, handler: Handler) => {
        handlers.push(handler)
        return Promise.resolve()
      },
    }
    await installOriginProxy(context as unknown as Context, {
      webSocket: upstream.socket,
      ...(hasGateway ? { gatewaySocket: upstream.socket } : {}),
      posts,
    })
    const request = {
      url: () => `${ORIGIN}${path}`,
      method: () => method,
      headers: () => ({ origin: ORIGIN }),
      allHeaders: () => Promise.resolve({ Origin: ORIGIN }),
      postDataBuffer: () => (body === undefined ? null : Buffer.from(body)),
    }
    const route = {
      request: () => request,
      abort: () => {
        outcome.push("aborted")
        return Promise.resolve()
      },
      fulfill: ({ status, body: answer }: { status: number; body: Buffer }) => {
        outcome.push([status, answer.toString("utf8")])
        return Promise.resolve()
      },
    }
    const failures: unknown[] = []
    for (const handler of handlers) {
      await handler(route).catch((error: unknown) => failures.push(error))
    }
    return { posts, outcome, failures }
  }

  it("gives the page what its server answered", async () => {
    expect(await visit("GET", "/about?a=1")).toEqual({
      posts: [],
      outcome: [[200, "the answer"]],
      failures: [],
    })
    expect(upstream.state.seen).toEqual([{ method: "GET", path: "/about?a=1", body: "" }])
  })

  it("aborts every redirect, because the browser would follow it out of the proxy", async () => {
    for (const status of REDIRECTS) {
      upstream.state.status = status
      const { outcome, failures } = await visit("GET", "/")
      expect({ outcome, failures }, String(status)).toEqual({ outcome: ["aborted"], failures: [] })
    }
    expect(upstream.state.seen).toHaveLength(REDIRECTS.length)
  })

  it("keeps the record and the body of a RUM message, also of one that is aborted", async () => {
    for (const status of [200, ...REDIRECTS]) {
      upstream.state.status = status
      const { posts, outcome } = await visit("POST", RUM_PATH, MESSAGE)
      expect(outcome, String(status)).toEqual([status === 200 ? [200, "the answer"] : "aborted"])
      expect(posts, String(status)).toEqual([
        {
          url: `${ORIGIN}${RUM_PATH}`,
          headers: { origin: ORIGIN },
          body: MESSAGE,
          responseStatus: status,
          responseHeaders: expect.objectContaining({ "x-example": "kept" }),
        },
      ])
      expect(upstream.state.seen.at(-1)).toEqual({ method: "POST", path: RUM_PATH, body: MESSAGE })
    }
  })

  it("records a RUM message that has no gateway to go to, and sends it nowhere", async () => {
    expect(await visit("POST", RUM_PATH, MESSAGE, false)).toEqual({
      posts: [
        {
          url: `${ORIGIN}${RUM_PATH}`,
          headers: { origin: ORIGIN },
          body: MESSAGE,
          responseStatus: null,
          responseHeaders: {},
        },
      ],
      outcome: ["aborted"],
      failures: [],
    })
    expect(upstream.state.seen).toEqual([])
  })

  it("records a RUM message that got no answer, and does not leave the page waiting", async () => {
    await upstream.close()
    const { posts, outcome, failures } = await visit("POST", RUM_PATH, MESSAGE)
    expect(posts).toMatchObject([{ body: MESSAGE, responseStatus: null }])
    expect(outcome).toEqual(["aborted"])
    expect(failures).toHaveLength(1)
  })
})

describe("proxy over HTTP", () => {
  const withOrigin = async (
    use: (server: Awaited<ReturnType<typeof startOriginHttpServer>>) => Promise<void>
  ) => {
    const sockets = { webSocket: upstream.socket, gatewaySocket: upstream.socket }
    const server = await startOriginHttpServer(sockets)
    try {
      await use(server)
    } finally {
      await server.close()
    }
  }
  const send = (origin: string) =>
    fetch(`${origin}${RUM_PATH}`, { method: "POST", body: MESSAGE, redirect: "manual" })

  it("gives the answer of the server and cuts every redirect", () =>
    withOrigin(async ({ origin }) => {
      const answer = await fetch(`${origin}/`, { redirect: "manual" })
      expect([answer.status, await answer.text()]).toEqual([200, "the answer"])
      for (const status of REDIRECTS) {
        upstream.state.status = status
        await expect(fetch(`${origin}/`, { redirect: "manual" }), String(status)).rejects.toThrow()
      }
    }))

  it("keeps the record and the body of a RUM message, also of one that is cut", () =>
    withOrigin(async ({ origin, requests }) => {
      expect((await send(origin)).status).toBe(200)
      upstream.state.status = 307
      await expect(send(origin)).rejects.toThrow()
      expect(upstream.state.seen.map(({ body }) => body)).toEqual([MESSAGE, MESSAGE])
      await upstream.close()
      await expect(send(origin)).rejects.toThrow()
      expect(requests).toMatchObject(
        [200, 307, null].map((responseStatus) => ({
          method: "POST",
          path: RUM_PATH,
          text: MESSAGE,
          responseStatus,
        }))
      )
    }))
})
