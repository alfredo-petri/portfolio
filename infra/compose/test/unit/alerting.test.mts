import assert from "node:assert/strict"
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"

import {
  ALERTING,
  type Container,
  EVALUATOR,
  FakeHost,
  type Minute,
  type ProcessResult,
  runProcess,
  simulateMails,
  type SmtpBehavior,
} from "../helpers/alerting.mts"
import { productionCompose } from "../helpers/compose.mts"
import { evidenceCases } from "../helpers/evidence-cases.mts"

type Rule = { code: string; evaluator: "host" | "signoz"; severity: string }

const CATALOG = JSON.parse(readFileSync(join(ALERTING, "catalog.json"), "utf8")) as Rule[]
const ENV_EXAMPLES = resolve(import.meta.dirname, "../../../env")
const HOUR = 3_600
const DAY = 24 * HOUR

const must = <T,>(value: T | undefined | null, message = "missing item"): T => {
  if (value === undefined || value === null) throw new Error(message)
  return value
}

const startHost = async (t: TestContext, behavior?: SmtpBehavior): Promise<FakeHost> => {
  const host = await FakeHost.start(behavior)
  t.after(() => host.close())
  return host
}

const container = (host: FakeHost, service: string): Container =>
  must(host.state.containers[service], service)

const subjects = (host: FakeHost): string[] => host.sink.mails.map(({ subject }) => subject)

// Synthetic condition of every code evaluated on the host. A test below requires one per code.
const CONDITIONS: Record<string, Record<string, (host: FakeHost) => void>> = {
  availability: {
    "origin answers 503": (host) => (host.state.routes["/"] = 503),
    "API route answers 503": (host) => (host.state.routes["/v1/"] = 503),
    "PostgreSQL does not answer SELECT 1": (host) =>
      (container(host, "postgres").health = "unhealthy"),
    "PostgreSQL is paused": (host) => (container(host, "postgres").status = "paused"),
    "no API slot is ready": (host) => {
      container(host, "api-a").health = "unhealthy"
      delete host.state.containers["api-b"]
    },
  },
  "backup-failed": {
    "last attempt failed": (host) => host.recordJob("backup", { succeeded: false }),
    "no recent backup": (host) => host.recordJob("backup", { valid_until: host.now - 1 }),
    "attempt killed before its end": (host) =>
      host.recordJob("backup", { started_at: host.now - 2 * HOUR, finished_at: host.now - DAY }),
    "verification failed": (host) =>
      host.recordJob("backup-verify", { succeeded: false, codes: ["storage-unavailable"] }),
  },
  "backup-set-invalid": {
    "verification finds an invalid set": (host) =>
      host.recordJob("backup-verify", { succeeded: false, codes: ["backup-set-invalid"] }),
  },
  "disk-usage": { "disk at 70%": (host) => (host.state.disk = 70) },
  "cpu-usage": { "CPU at 95%": (host) => (host.state.cpu = 95) },
  "memory-usage": { "RAM at 90%": (host) => (host.state.memoryUsed = 90) },
  "container-restart": {
    "restart count increases": (host) => (container(host, "worker").restarts += 1),
  },
  "certificate-expiry": {
    "certificate expires in 10 days": (host) => (host.state.certificateDays = 10),
    "renewal failed": (host) => (host.state.units["certbot.service"] = "failed"),
  },
  "erasure-origin-expiry": {
    "origin past its deadline": (host) => registerOrigin(host, { due: host.now - 60 }),
  },
  "erasure-coverage-delay": {
    "last export failed": (host) => host.recordJob("erasure-export", { succeeded: false }),
    "no export within the limit": (host) =>
      host.recordJob("erasure-export", { valid_until: host.now - 1 }),
    "delayed batches in storage": (host) =>
      host.recordJob("backup-verify", { succeeded: false, codes: ["erasure-coverage-delayed"] }),
  },
  "stack-degraded": {
    "ClickHouse stopped": (host) => (container(host, "signoz-clickhouse").status = "exited"),
    "migrator failed": (host) => (container(host, "signoz-schema-migrator").exit_code = 1),
    "retention refused": (host) => (container(host, "signoz-retention").exit_code = 1),
    "alert rules not provisioned": (host) =>
      (container(host, "signoz-alert-rules").health = "unhealthy"),
    "firewall not loaded": (host) => (host.state.units["portfolio-firewall.service"] = "failed"),
  },
}

const registerOrigin = (host: FakeHost, options: { due: number; discarded?: boolean }): void => {
  const directory = join(host.origins, "restore-1")
  mkdirSync(directory, { recursive: true })
  const instant = new Date(options.due * 1000).toISOString()
  writeFileSync(
    join(directory, "origin.json"),
    JSON.stringify({
      version: 1,
      originId: "restore-1",
      switchedAt: new Date((options.due - 7 * DAY) * 1000).toISOString(),
      discardAfter: instant,
      discardedAt: options.discarded ? instant : null,
    })
  )
}

describe("host alert evaluator (Spec 004, 10.2, D-036, T18)", { concurrency: 4 }, () => {
  it("fails first: refuses a missing recipient before connecting to SMTP", async (t) => {
    const host = await startHost(t)
    const result = await host.evaluate({ ALERTS_RECIPIENT: undefined })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ALERTS_RECIPIENT is required/)
    assert.equal(host.sink.connections(), 0)
  })

  it("assigns each code of the catalog to an evaluator with a synthetic condition", () => {
    const codes = CATALOG.map(({ code }) => code)
    assert.equal(new Set(codes).size, 15)
    const onHost = CATALOG.filter(({ evaluator }) => evaluator === "host").map(({ code }) => code)
    assert.deepEqual(Object.keys(CONDITIONS).sort(), onHost.sort())
    assert.doesNotMatch(JSON.stringify(CATALOG), /@/, "no fixed address")
  })

  it("knows every long-running service and one-shot of the production Compose", async () => {
    const { services } = productionCompose()
    const expected = Object.keys(services).filter((name) => !services[name]?.profiles)
    const listed = await runProcess(
      "python3",
      [
        "-c",
        "import json, evaluator as e; print(json.dumps([*e.SERVICES, *e.ONE_SHOTS, *sum(e.SLOTS.values(), ())]))",
      ],
      { PATH: process.env.PATH, PYTHONPATH: ALERTING, PYTHONDONTWRITEBYTECODE: "1" }
    )
    assert.deepEqual((JSON.parse(listed.stdout) as string[]).sort(), expected.sort())
  })

  it("sends nothing while every signal is normal", async (t) => {
    const host = await startHost(t)
    registerOrigin(host, { due: host.now - DAY, discarded: true })
    const result = await host.run(12)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, "")
    assert.equal(host.sink.connections(), 0)
  })

  for (const [code, conditions] of Object.entries(CONDITIONS)) {
    for (const [condition, apply] of Object.entries(conditions)) {
      it(`sends ${code} when ${condition}`, async (t) => {
        const host = await startHost(t)
        await host.run(1)
        assert.deepEqual(subjects(host), [])
        apply(host)
        await host.run(7)
        const mail = host.sink.mails.find(({ text }) => text.includes(`code: ${code}\r\n`))
        assert.ok(mail, `no ${code} in ${JSON.stringify(subjects(host))}`)
        const { severity } = must(CATALOG.find((rule) => rule.code === code))
        assert.match(mail.subject, new RegExp(`^\\[portfolio\\] \\[(critical|${severity})\\] `))
      })
    }
  }

  it("waits for the second consecutive failure before reporting the availability", async (t) => {
    const host = await startHost(t)
    host.state.routes["/"] = 503
    await host.run(1)
    host.state.routes["/"] = 200
    await host.run(1)
    host.state.routes["/"] = 503
    await host.run(1)
    assert.deepEqual(subjects(host), [])
    await host.run(1)
    assert.deepEqual(subjects(host), ["[portfolio] [critical] availability"])
  })

  it("sends one alert during a day of failed attempts, a daily reminder and the recovery", async (t) => {
    const host = await startHost(t)
    for (let attempt = 0; attempt < 95; attempt += 1) {
      host.advance(15 * 60)
      host.recordJob("backup", { succeeded: false })
      await host.observe()
      assert.equal((await host.evaluate()).status, 0)
    }
    assert.deepEqual(subjects(host), ["[portfolio] [critical] backup-failed"])
    await host.run(30)
    assert.equal(host.sink.mails.length, 2, "one reminder after 24 hours")
    host.recordJob("backup", {})
    await host.run(10)
    assert.deepEqual(subjects(host).slice(2), ["[portfolio] [resolved] backup-failed"])
    assert.match(must(host.sink.mails[2]).text, /state: resolved/)
  })

  it("raises a disk warning to critical at 85%", async (t) => {
    const host = await startHost(t)
    host.state.disk = 70
    await host.run(2)
    host.state.disk = 85
    await host.run(3)
    assert.deepEqual(subjects(host), [
      "[portfolio] [warning] disk-usage",
      "[portfolio] [critical] disk-usage",
    ])
  })

  it("reports a container that is never healthy in any state of its crash loop", async (t) => {
    for (const [status, health] of [
      ["created", null],
      ["running", "starting"],
      ["running", "unhealthy"],
      ["restarting", "unhealthy"],
      ["exited", "unhealthy"],
    ] as const) {
      const host = await startHost(t)
      Object.assign(container(host, "signoz-clickhouse"), { status, health })
      await host.run(7)
      assert.equal(host.sink.mails.length, 1, status)
      const shown = status === "running" ? health : status
      const detail = `detail: container signoz-clickhouse is ${shown}`
      assert.ok(must(host.sink.mails[0]).text.includes(detail), detail)
    }
  })

  it("sends a new detail of an open alert once, with a pause between e-mails", async (t) => {
    const host = await startHost(t)
    container(host, "signoz-clickhouse").status = "exited"
    await host.run(7)
    assert.equal(host.sink.mails.length, 1)

    // The worker stops while the alert about ClickHouse is open.
    await host.run(15)
    container(host, "worker").status = "exited"
    await host.run(7)
    assert.equal(host.sink.mails.length, 2)
    const { subject, text } = must(host.sink.mails[1])
    assert.equal(subject, "[portfolio] [critical] stack-degraded")
    assert.match(text, /detail: container worker is exited/)
    assert.match(text, /detail: container signoz-clickhouse is exited/)

    // Several problems in a row share an e-mail, and changes of state of the same container none.
    host.state.units["portfolio-firewall.service"] = "failed"
    await host.run(3)
    container(host, "signoz-ui").health = "unhealthy"
    await host.run(10)
    assert.equal(host.sink.mails.length, 2, "both wait for the pause")
    for (let round = 0; round < 45; round += 1) {
      container(host, "worker").status = round % 2 ? "exited" : "restarting"
      container(host, "signoz-keeper").health = round % 20 < 10 ? "unhealthy" : "healthy"
      await host.run(1)
    }
    const later = host.sink.mails.slice(2)
    // The Keeper goes down for 10 minutes every 20, and each time is a new problem.
    assert.ok(later.length >= 1 && later.length <= 3, `${later.length} e-mails in 45 minutes`)
    assert.match(later.map((mail) => mail.text).join(), /portfolio-firewall\.service is not active/)
    assert.match(later.map((mail) => mail.text).join(), /container signoz-ui is unhealthy/)
  })

  it("sends a problem again when it comes back while another keeps the alert open", async (t) => {
    const host = await startHost(t)
    container(host, "signoz-clickhouse").status = "exited"
    container(host, "worker").status = "exited"
    await host.run(7)
    assert.equal(host.sink.mails.length, 1)

    // The worker recovers for longer than an alert takes to end, and stops again for good.
    container(host, "worker").status = "running"
    await host.run(10)
    assert.equal(host.sink.mails.length, 1)
    container(host, "worker").status = "exited"
    await host.run(4)
    assert.equal(host.sink.mails.length, 1, "the problem must hold before the e-mail")
    await host.run(3)
    assert.equal(host.sink.mails.length, 2)
    assert.match(must(host.sink.mails[1]).text, /detail: container worker is exited/)
    await host.run(17)
    assert.equal(host.sink.mails.length, 2, "one e-mail per relapse")
  })

  it("sends a problem that becomes critical in an alert that is already critical", async (t) => {
    const host = await startHost(t)
    host.state.disk = 90
    host.state.otherDisks["/boot"] = 75
    await host.run(16)
    assert.deepEqual(subjects(host), ["[portfolio] [critical] disk-usage"])
    host.state.otherDisks["/boot"] = 99
    await host.run(1)
    assert.equal(host.sink.mails.length, 2)
    assert.match(must(host.sink.mails[1]).text, /detail: \/boot at 99%/)

    // Back to a warning for a while and critical again.
    host.state.otherDisks["/boot"] = 75
    await host.run(6)
    host.state.otherDisks["/boot"] = 99
    await host.run(27)
    assert.equal(host.sink.mails.length, 3)
  })

  it("does not turn a fast alternation into e-mails", async (t) => {
    const host = await startHost(t)
    host.state.disk = 90
    container(host, "signoz-clickhouse").status = "exited"
    for (let round = 0; round < 40; round += 1) {
      container(host, "worker").status = round % 6 < 3 ? "exited" : "running"
      host.state.otherDisks["/boot"] = round % 2 ? 84 : 86
      host.state.otherDisks["/srv"] = round % 6 < 3 ? 75 : 40
      await host.run(1)
    }
    const codes = subjects(host).map((subject) => subject.split(" ").at(-1))
    const count = (code: string) => codes.filter((item) => item === code).length
    // The start, and at most the one that adds what appeared after it.
    assert.ok(count("disk-usage") <= 2, `${count("disk-usage")} e-mails about disks`)
    assert.ok(count("stack-degraded") <= 2, `${count("stack-degraded")} e-mails about the stack`)
  })

  it("keeps the pause between e-mails when a problem comes and goes slowly", async (t) => {
    const host = await startHost(t)
    host.state.disk = 90
    const sentAt: number[] = []
    for (let minute = 0; minute < 50; minute += 1) {
      host.state.otherDisks["/boot"] = minute % 7 === 0 ? 90 : 40
      await host.run(1)
      while (sentAt.length < host.sink.mails.length) sentAt.push(minute)
    }
    assert.ok(sentAt.length >= 3, "each time is a new problem")
    for (const [index, minute] of sentAt.slice(1).entries()) {
      assert.ok(minute - (sentAt[index] ?? 0) >= 15, `e-mails at ${sentAt.join(", ")}`)
    }
  })

  it("sends a problem again when the e-mail about its recovery could not be sent", async (t) => {
    const host = await startHost(t)
    host.state.disk = 90
    await host.run(2)
    host.state.disk = 40
    for (let minute = 0; minute < 10; minute += 1) {
      host.advance(60)
      await host.observe()
      await host.evaluate({ ALERTS_SMTP_PORT: "1" })
    }
    assert.equal(host.sink.mails.length, 1)
    host.state.disk = 90
    await host.run(6)
    assert.deepEqual(subjects(host), Array(2).fill("[portfolio] [critical] disk-usage"))
  })

  it("does not take a failed observation for a recovery", async (t) => {
    const host = await startHost(t)
    container(host, "worker").status = "exited"
    host.state.units["portfolio.service"] = "failed"
    await host.run(7)
    assert.equal(host.sink.mails.length, 1)
    host.dockerFails = true
    await host.run(16)
    host.dockerFails = false
    await host.run(17)
    const later = host.sink.mails.slice(1).map((mail) => mail.text)
    assert.equal(later.length, 1, later.join("\n---\n"))
    assert.match(must(later[0]), /the container check has no usable data/)
  })

  it("sends a relapse while another check has no answer", async (t) => {
    const host = await startHost(t)
    container(host, "signoz-clickhouse").status = "exited"
    container(host, "worker").status = "exited"
    await host.run(7)
    assert.equal(host.sink.mails.length, 1)
    host.writeEvidence("backup", "{")
    await host.run(16)
    assert.equal(host.sink.mails.length, 2, "the damaged evidence")

    // Only the containers tell about the worker, and they are observed all the time.
    container(host, "worker").status = "running"
    await host.run(10)
    assert.equal(host.sink.mails.length, 2)
    container(host, "worker").status = "exited"
    await host.run(7)
    assert.equal(host.sink.mails.length, 3)
    assert.match(must(host.sink.mails[2]).text, /detail: container worker is exited/)

    // The same code from two checks, one of them without an answer.
    const failing = await startHost(t)
    failing.state.routes["/"] = 503
    await failing.run(3)
    failing.dockerFails = true
    failing.state.routes["/"] = 200
    await failing.run(16)
    failing.state.routes["/"] = 503
    await failing.run(3)
    const texts = failing.sink.mails.map((mail) => mail.text)
    assert.equal(texts.filter((text) => /detail: public route \/ failed/.test(text)).length, 2)
    assert.doesNotMatch(subjects(failing).join(), /resolved/)
  })

  it("waits for the second consecutive failure while another check has no answer", async (t) => {
    const host = await startHost(t)
    host.dockerFails = true
    for (const status of [503, 200, 503]) {
      host.state.routes["/"] = status
      await host.run(1)
    }
    assert.deepEqual(subjects(host), [])
    await host.run(1)
    assert.deepEqual(subjects(host), ["[portfolio] [critical] availability"])
  })

  it("does not repeat an e-mail for a value that keeps changing", async (t) => {
    const host = await startHost(t)
    for (let percent = 70; percent < 85; percent += 1) {
      host.state.disk = percent
      await host.run(5)
    }
    assert.deepEqual(subjects(host), ["[portfolio] [warning] disk-usage"])
  })

  it("delivers without writing to the disk and does not repeat the e-mail", async (t) => {
    const host = await startHost(t)
    await host.run(1)
    const state = join(host.directory, "state")
    // A directory without write permission fails at the same point as a full disk.
    chmodSync(state, 0o500)
    host.state.disk = 97
    const first = await host.run(1)
    assert.equal(first.status, 0)
    assert.match(first.stderr, /the state was not saved/)
    await host.run(5)
    assert.deepEqual(subjects(host), ["[portfolio] [critical] disk-usage"])

    chmodSync(state, 0o700)
    await host.run(1)
    assert.deepEqual(readdirSync(join(host.directory, "memory")), [])
    await host.run(3)
    assert.equal(host.sink.mails.length, 1, "the state returned to the disk")
  })

  it("keeps the other alerts when a file has valid JSON of another shape", async (t) => {
    const shapes = ["[1]", "1", "null", '"text"', '{"alerts":[]}', '{"alerts":{"disk-usage":[1]}}']
    for (const shape of [
      ...shapes,
      '{"alerts":{"disk-usage":{"notified_at":"x"}},"restarts":[1],"cpu":{"a":1},"first_seen":"x"}',
      '{"alerts":{"disk-usage":{"notified_at":NaN,"severity":"critical"}}}',
      '{"alerts":{"disk-usage":{"notified_at":1,"severity":"warning","details":{"/":1}}}}',
    ]) {
      const host = await startHost(t)
      host.state.disk = 90
      writeFileSync(join(host.directory, "state/state.json"), shape)
      const result = await host.run(1)
      assert.equal(result.status, 0, `${shape}: ${result.stderr}`)
      assert.doesNotMatch(result.stderr, /Traceback|AttributeError/)
      assert.match(subjects(host).join(), /disk-usage/, shape)
    }
    for (const shape of [...shapes, '{"codes":1}', '{"valid_until":"x"}', '{"codes":[[1]]}']) {
      const host = await startHost(t)
      host.state.disk = 90
      host.writeEvidence("backup", shape)
      await host.run(1)
      const text = host.sink.mails.map((mail) => mail.text).join()
      assert.match(text, /code: disk-usage/, shape)
      assert.match(text, /detail: the evidence of backup is damaged/, shape)
    }
  })

  it("does not let a state from the future silence the alerts", async (t) => {
    const future = 9_999_999_999
    const open = { bad_since: 1.7e9, notified_at: future, severity: "critical" }
    const seen = { since: future, seen_at: future, sent: true }
    for (const alert of [open, { ...open, details: { "/": seen } }, { ok_since: future }]) {
      const host = await startHost(t)
      host.state.disk = 90
      host.writeEvidence("backup", undefined)
      const state = { alerts: { "disk-usage": alert }, first_seen: future }
      writeFileSync(join(host.directory, "state/state.json"), JSON.stringify(state))
      await host.run(1)
      assert.match(subjects(host).join(), /disk-usage/)
      host.advance(40 * HOUR)
      await host.run(1)
      const text = host.sink.mails.map((mail) => mail.text).join()
      assert.match(text, /detail: no recent successful backup/)
    }
  })

  it("alerts on a new host that never completes its first jobs", async (t) => {
    const host = await startHost(t)
    for (const job of ["backup", "backup-verify", "erasure-export"]) {
      host.writeEvidence(job, undefined)
    }
    await host.run(1)
    host.advance(HOUR - 5 * 60)
    await host.run(1)
    assert.deepEqual(subjects(host), [], "the first hour is quiet")
    host.advance(10 * 60)
    await host.run(1)
    assert.deepEqual(subjects(host), ["[portfolio] [critical] erasure-coverage-delay"])
    host.advance(37 * HOUR)
    await host.run(1)
    assert.doesNotMatch(subjects(host).join(), /backup-failed/, "within 39 hours")
    host.advance(2 * HOUR)
    await host.run(1)
    assert.match(subjects(host).join(), /\[critical\] backup-failed/)
    const before = host.sink.mails.length
    host.advance(DAY)
    await host.run(1)
    assert.ok(host.sink.mails.length > before, "and it insists every day")
  })

  it("refuses the state of an isolated origin that cannot be trusted", async (t) => {
    const host = await startHost(t)
    const iso = (seconds: number) => new Date(seconds * 1000).toISOString()
    const good = {
      version: 1,
      originId: "restore-1",
      switchedAt: iso(host.now - DAY),
      discardAfter: iso(host.now + 6 * DAY),
      discardedAt: null,
      targetFingerprint: "a field that a newer version of the library adds",
    }
    const path = join(host.origins, "restore-1/origin.json")
    const damaged = async (write: () => void): Promise<boolean> => {
      rmSync(host.origins, { recursive: true, force: true })
      mkdirSync(join(host.origins, "restore-1"), { recursive: true })
      write()
      rmSync(join(host.directory, "state/state.json"), { force: true })
      const before = host.sink.mails.length
      await host.observe()
      assert.equal((await host.evaluate()).status, 0)
      const text = host.sink.mails.slice(before).map((mail) => mail.text)
      return text.join().includes("detail: the state of an isolated origin is damaged")
    }
    const json = (change: Record<string, unknown>) => (): void =>
      writeFileSync(path, JSON.stringify({ ...good, ...change }))
    assert.equal(await damaged(json({})), false)
    assert.equal(await damaged(json({ discardedAt: iso(host.now - 60) })), false)
    for (const [name, write] of Object.entries({
      "a deadline in 2100": json({ discardAfter: "2100-01-01T00:00:00Z" }),
      "a deadline before the switch": json({ discardAfter: iso(host.now - 2 * DAY) }),
      "a switch in the future": json({ switchedAt: iso(host.now + 2 * HOUR) }),
      "a discard in the future": json({ discardedAt: iso(host.now + 2 * HOUR) }),
      "a discard as a boolean": json({ discardedAt: true }),
      "no discard": json({ discardedAt: undefined }),
      "a time without a zone": json({ discardAfter: iso(host.now + DAY).slice(0, -1) }),
      "another version": json({ version: 2 }),
      empty: () => writeFileSync(path, ""),
      truncated: () => writeFileSync(path, JSON.stringify(good).slice(0, -5)),
      "a list": () => writeFileSync(path, "[1]"),
      "a link": () => {
        writeFileSync(`${path}.target`, JSON.stringify(good))
        symlinkSync(`${path}.target`, path)
      },
      "a link to nowhere": () => symlinkSync("/nonexistent", path),
      "no state": (): void => undefined,
    })) {
      assert.equal(await damaged(write), true, name)
    }
  })

  it("observes the Docker context of the host file", async (t) => {
    const host = await startHost(t)
    host.context = "rootless"
    await host.run(1)
    const observation = JSON.parse(readFileSync(join(host.observation, "host.json"), "utf8"))
    assert.equal(observation.containers.length, Object.keys(host.state.containers).length)
  })

  it("reads a healthcheck output with separators that Python takes for line breaks", async (t) => {
    const host = await startHost(t)
    host.healthOutput = "before\u0085after\u2028end\u001c"
    container(host, "worker").status = "exited"
    assert.equal((await host.observe()).stderr, "")
    const observation = JSON.parse(readFileSync(join(host.observation, "host.json"), "utf8"))
    assert.equal(observation.containers.length, Object.keys(host.state.containers).length)
  })

  it("reports a host state that cannot be observed instead of taking it for healthy", async (t) => {
    const host = await startHost(t)
    container(host, "worker").restarts = 1
    await host.run(1)
    // Docker is down: no container state, and the e-mail does not depend on it.
    for (let minute = 0; minute < 12; minute += 1) {
      host.advance(60)
      await host.observe()
      const path = join(host.observation, "host.json")
      const observation = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
      writeFileSync(path, JSON.stringify({ ...observation, containers: null }))
      assert.equal((await host.evaluate()).status, 0)
    }
    assert.deepEqual(subjects(host), [
      "[portfolio] [warning] container-restart",
      "[portfolio] [critical] stack-degraded",
    ])
    assert.match(must(host.sink.mails[1]).text, /the container check has no usable data/)

    const stale = await startHost(t)
    await stale.observe()
    for (let minute = 0; minute < 10; minute += 1) {
      stale.advance(60)
      await stale.evaluate()
    }
    assert.match(subjects(stale).join(), /stack-degraded/)
  })

  it("records the failure of a Docker client that does not answer", async (t) => {
    const host = await startHost(t)
    await host.observe()
    host.program("docker", "exit 1")
    const result = await runProcess(
      "python3",
      [EVALUATOR, "--observation", host.observation, "observe", "--origins", host.origins],
      { PATH: `${join(host.directory, "bin")}:${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: "1" }
    )
    assert.equal(result.status, 0)
    assert.match(result.stderr, /containers are not observable/)
    const observation = JSON.parse(readFileSync(join(host.observation, "host.json"), "utf8"))
    assert.equal(observation.containers, null)
    assert.equal(observation.disks.length, 1)
  })

  it("reads the state written by the isolated origin library", async (t) => {
    const { registerIsolatedOrigin } =
      await import("../../../../packages/operations/src/origin-isolation.ts")
    const host = await startHost(t)
    const target = join(host.directory, "old-database")
    mkdirSync(target)
    const switchedAt = new Date((host.now - 8 * DAY) * 1000)
    await registerIsolatedOrigin({
      directory: join(host.origins, "restore-1"),
      originId: "restore-1",
      targetPath: target,
      clock: { now: async () => switchedAt },
    })
    await host.run(1)
    assert.deepEqual(subjects(host), ["[portfolio] [warning] erasure-origin-expiry"])
  })
})

describe("amount of alert e-mails (Spec 004, 10.2, T18)", () => {
  const DAY_MINUTES = 24 * 60
  const LIMIT = 10
  const repeat = (cycle: readonly Minute[], minutes = DAY_MINUTES): Minute[] =>
    Array.from({ length: minutes }, (_, minute) => must(cycle[minute % cycle.length]))
  const quiet = (minutes: number): Minute[] => Array<Minute>(minutes).fill({})
  // The severity that the owner knows at each minute.
  const known = (mails: ReturnType<typeof simulateMails>, minute: number): string => {
    const mail = mails.filter((item) => item.minute <= minute).at(-1)
    return !mail || mail.state === "resolved" ? "none" : mail.severity
  }
  // A small generator with a seed, so that a failure repeats.
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31
    return seed / 2 ** 31
  }
  const randomDay = (seed: number): Minute[] => {
    const next = random(seed)
    const minutes: Minute[] = []
    while (minutes.length < 2 * DAY_MINUTES) {
      const problems: Minute = {}
      for (const name of ["/", "/boot"]) {
        const draw = next()
        if (draw < 0.6) problems[name] = draw < 0.3 ? "warning" : "critical"
      }
      minutes.push(...Array<Minute>(1 + Math.floor(next() * 20)).fill(problems))
    }
    return minutes.slice(0, 2 * DAY_MINUTES)
  }

  it("sends at most two e-mails in 15 minutes while the alert stays open", () => {
    // A warning that turns critical at once, and new problems whenever the pause ends.
    const worst = simulateMails("disk-usage", [
      { "/": "warning" },
      { "/": "critical" },
      ...Array<Minute>(14).fill({ "/": "warning" }),
      { "/": "warning", "/boot": "warning" },
      { "/": "critical", "/boot": "warning" },
    ])
    assert.deepEqual(
      worst.map(({ minute, severity }) => [minute, severity]),
      [
        [0, "warning"],
        [1, "critical"],
        [16, "warning"],
        [17, "critical"],
      ],
      "a change to critical does not wait"
    )
    for (let seed = 1; seed <= 20; seed += 1) {
      const mails = simulateMails("disk-usage", randomDay(seed))
      for (const [index, mail] of mails.entries()) {
        const window = mails.slice(index).filter(({ minute }) => minute < mail.minute + 15)
        const closed = window.findIndex(({ state }) => state === "resolved")
        const open = closed < 0 ? window : window.slice(0, closed)
        assert.ok(open.length <= 2, `seed ${seed}: ${JSON.stringify(open)}`)
      }
    }
  })

  it("limits the e-mails of a code that opens and closes all day", () => {
    const flapping: Minute[] = [{ "/": "warning" }, { "/": "critical" }, ...quiet(6)]
    for (const [code, cycle] of [
      ["disk-usage", flapping],
      ["disk-usage", [{ "/": "warning" }, ...quiet(6)]],
      ["availability", [{ api: "warning" }, { api: "warning" }, ...quiet(6)]],
      ["cpu-usage", [{ CPU: "warning" }, ...quiet(6)]],
    ] as [string, Minute[]][]) {
      const mails = simulateMails(code, repeat(cycle))
      assert.ok(mails.length >= LIMIT && mails.length <= LIMIT + 1, `${code}: ${mails.length}`)
      assert.deepEqual(
        mails.map(({ last }) => last),
        mails.map((_mail, index) => index + 1 >= LIMIT),
        "the e-mail that reaches the limit says so"
      )
    }
  })

  it("never leaves the owner with less than critical, whatever the limit holds back", () => {
    const flapping = repeat([{ "/": "warning" }, ...quiet(6)], 600)
    const mails = simulateMails("disk-usage", [
      ...flapping,
      { "/": "warning" },
      { "/": "critical" },
      ...Array<Minute>(5).fill({ "/": "critical" }),
    ])
    assert.equal(mails.at(-1)?.minute, 601, "at the minute of the change")
    assert.equal(mails.at(-1)?.severity, "critical")
    for (let seed = 1; seed <= 20; seed += 1) {
      const minutes = randomDay(seed)
      const sent = simulateMails("disk-usage", minutes)
      assert.ok(sent.length <= 2 * (LIMIT + 5), `seed ${seed}: ${sent.length}`)
      for (const [minute, problems] of minutes.entries()) {
        if (!Object.values(problems).includes("critical")) continue
        assert.equal(known(sent, minute), "critical", `seed ${seed}, minute ${minute}`)
      }
    }
  })

  it("sends the first e-mail about each problem of the day above the limit", () => {
    // The stack flaps because of ClickHouse, and then the worker stops for good.
    const cycle: Minute[] = [...Array<Minute>(7).fill({ clickhouse: "warning" }), ...quiet(6)]
    const flapping = repeat(cycle, 600)
    const before = simulateMails("stack-degraded", flapping).length
    const blip = simulateMails("stack-degraded", [...flapping, { worker: "warning" }, ...quiet(9)])
    assert.equal(blip.length, before, "a problem shorter than its hold is not one")
    const mails = simulateMails("stack-degraded", [
      ...flapping,
      ...Array<Minute>(60).fill({ clickhouse: "warning", worker: "warning" }),
    ])
    assert.equal(mails.length, before + 1)
  })

  it("starts again at midnight UTC and tells what it held back", () => {
    const start = 12 * 60
    const flapping = repeat([{ CPU: "warning" }, ...quiet(6)], start - 60)
    const mails = simulateMails(
      "cpu-usage",
      [...flapping, ...Array<Minute>(120).fill({ CPU: "warning" })],
      start
    )
    assert.ok(mails.at(-2)?.last)
    assert.deepEqual(mails.at(-1), {
      minute: start,
      state: "firing",
      severity: "warning",
      last: false,
    })
  })

  it("writes the limit in the e-mail and keeps the evaluator healthy after it", async (t) => {
    const host = await startHost(t)
    let result: ProcessResult = { status: 0, stdout: "", stderr: "" }
    host.now = Math.floor(host.now / DAY) * DAY + HOUR
    for (let cycle = 0; cycle < 8; cycle += 1) {
      host.state.disk = 75
      result = await host.run(1)
      host.state.disk = 40
      if (cycle < 7) await host.run(6)
    }
    const texts = host.sink.mails.map(({ text }) => text)
    assert.equal(texts.length, LIMIT)
    assert.deepEqual(
      texts.map((text) => text.includes("note: limit of 10 e-mails a day about this code reached")),
      [...Array<boolean>(LIMIT - 1).fill(false), true]
    )
    assert.equal(result.status, 0, "the heartbeat must not stop")
    assert.match(result.stdout, /suppressed by the daily limit: disk-usage/)
  })
})

describe("job evidence (Spec 004, 10.2, T18)", () => {
  const runJob = (host: FakeHost, job: string, script: string): Promise<ProcessResult> =>
    runProcess(
      "python3",
      [EVALUATOR, "--evidence", host.evidence, "run", job, "--", "/bin/sh", "-c", script],
      { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1" }
    )
  const evidence = (host: FakeHost, job: string) =>
    JSON.parse(readFileSync(join(host.evidence, `${job}.json`), "utf8")) as Record<string, unknown>

  it("dates the last valid backup by the daily set that the job verified", async (t) => {
    const host = await startHost(t)
    host.writeEvidence("backup", undefined)
    const today = new Date().toISOString().slice(0, 10)
    const line = (day: string) =>
      `echo 'external backup verified: some-id (daily/${day}/backup-manifest.json)'`
    // 36 hours after the 03:00 UTC schedule of that day, however late the job ran.
    const expiry = Date.parse(`${today}T03:00:00Z`) / 1000 + 36 * HOUR
    const result = await runJob(host, "backup", line(today))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /external backup verified/, "the journal keeps the output")
    assert.equal(evidence(host, "backup").valid_until, expiry)

    const failed = await runJob(host, "backup", "echo 'external backup failed' >&2; exit 3")
    assert.equal(failed.status, 3, "systemd retries by the exit code")
    const after = evidence(host, "backup")
    assert.equal(after.succeeded, false)
    assert.equal(after.valid_until, expiry)

    const silent = await runJob(host, "backup", "true")
    assert.equal(silent.status, 0)
    assert.equal(evidence(host, "backup").succeeded, false, "a success without a set is no proof")

    for (const day of ["9999-12-31", "2026-02-31", "2026-13-01", "0000-00-00", "2026-12-01"]) {
      const refused = await runJob(host, "backup", line(day))
      assert.equal(refused.status, 0, `${day}: ${refused.stderr}`)
      assert.equal(evidence(host, "backup").succeeded, false, day)
      assert.equal(
        evidence(host, "backup").valid_until,
        expiry,
        `${day} must not extend the validity`
      )
    }
  })

  it("accepts the two days of a run that crosses midnight and no other", async () => {
    const instant = (text: string) => Date.parse(text) / 1000
    const start = instant("2026-12-24T23:58:00Z")
    const end = instant("2026-12-25T00:03:00Z")
    const check = async (day: string): Promise<unknown> => {
      const code = `import json, evaluator as e; print(json.dumps(e.valid_until("backup", ${start}, ${end}, "${day}")))`
      const result = await runProcess("python3", ["-c", code], {
        PATH: process.env.PATH,
        PYTHONPATH: ALERTING,
        PYTHONDONTWRITEBYTECODE: "1",
      })
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
    assert.equal(await check("2026-12-24"), instant("2026-12-25T15:00:00Z"))
    assert.equal(await check("2026-12-25"), instant("2026-12-26T15:00:00Z"))
    assert.equal(await check("2026-12-23"), null)
    assert.equal(await check("2026-12-26"), null)
  })

  it("runs the job even when the evidence cannot be read or written", async (t) => {
    const host = await startHost(t)
    host.writeEvidence("erasure-export", "{")
    assert.equal((await runJob(host, "erasure-export", "exit 0")).status, 0)
    assert.equal(evidence(host, "erasure-export").succeeded, true)
    // A failure must not keep a validity that no success could have given.
    host.recordJob("erasure-export", { valid_until: 4_102_444_800 })
    assert.equal((await runJob(host, "erasure-export", "exit 1")).status, 1)
    assert.equal(evidence(host, "erasure-export").valid_until, undefined)

    rmSync(host.evidence, { recursive: true })
    const result = await runJob(host, "erasure-export", "echo exported")
    assert.equal(result.status, 0)
    assert.match(result.stdout, /exported/)
    assert.match(result.stderr, /evidence could not be written/)
  })

  it("matches the output of the backup and verification CLIs", () => {
    const cli = (name: string) =>
      readFileSync(
        resolve(import.meta.dirname, `../../../../packages/operations/src/cli/${name}.ts`),
        "utf8"
      )
    assert.ok(
      cli("external-backup").includes(
        "`external backup ${verb}: ${result.manifest.id} (${result.manifestKey})\\n`"
      )
    )
    assert.ok(cli("external-backup").includes("`remote-backup: ${alert.code}\\n`"))
    assert.ok(cli("verify-backups").includes("`remote-verification: ${alert.code} "))
  })

  it("keeps the alert codes of the verification", async (t) => {
    const host = await startHost(t)
    const result = await runJob(
      host,
      "backup-verify",
      "echo 'remote-verification: backup-set-invalid daily/x action_by=y' >&2; exit 1"
    )
    assert.equal(result.status, 1)
    assert.deepEqual(evidence(host, "backup-verify").codes, ["backup-set-invalid"])
  })
})

describe("alert e-mail delivery (D-036, T18)", { concurrency: 4 }, () => {
  const degraded = async (t: TestContext, behavior?: SmtpBehavior): Promise<FakeHost> => {
    const host = await startHost(t, behavior)
    host.state.disk = 90
    await host.observe()
    return host
  }

  it("refuses an invalid or unsafe configuration before connecting", async (t) => {
    const host = await degraded(t)
    const credentials = { ALERTS_SMTP_USERNAME: "user", ALERTS_SMTP_PASSWORD: "secret-sentinel" }
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ ALERTS_SMTP_HOST: "" }, /ALERTS_SMTP_HOST is required/],
      [{ ALERTS_SMTP_HOST: "bad host" }, /ALERTS_SMTP_HOST must be/],
      [{ ALERTS_SMTP_PORT: "70000" }, /ALERTS_SMTP_PORT must be/],
      [{ ALERTS_SMTP_TLS: "ssl" }, /ALERTS_SMTP_TLS must be/],
      [{ ALERTS_SMTP_FROM: "not-an-email" }, /ALERTS_SMTP_FROM must be/],
      [{ ALERTS_RECIPIENT: "a@b.test\r\nBcc: evil@example.test" }, /ALERTS_RECIPIENT must be/],
      [{ ALERTS_SMTP_USERNAME: "user" }, /must be provided together/],
      [{ ALERTS_SMTP_PASSWORD: "secret-sentinel" }, /must be provided together/],
      [{ ...credentials, ALERTS_SMTP_PASSWORD: "secret-sentinel-é" }, /PASSWORD must have only/],
      [{ ...credentials, ALERTS_SMTP_USERNAME: "usuário" }, /USERNAME must have only/],
      [{ ALERTS_SMTP_TIMEOUT_MS: "60000" }, /ALERTS_SMTP_TIMEOUT_MS must be/],
      [{ ALERTS_SUBJECT_PREFIX: "a\nBcc: x" }, /ALERTS_SUBJECT_PREFIX is invalid/],
      [{ ALERTS_SMTP_HOST: "192.0.2.1", ...credentials }, /none is only allowed on loopback/],
      [{ ALERTS_SMTP_HOST: "127.0.0.1.example.test" }, /none is only allowed on loopback/],
      [
        { ALERTS_SMTP_HOST: "smtp.example.test", ALERTS_SMTP_TLS: "tls", ALERTS_SMTP_PORT: "587" },
        /requires port 465/,
      ],
    ]
    for (const [extra, message] of cases) {
      const result = await host.evaluate(extra)
      assert.equal(result.status, 1, JSON.stringify(extra))
      assert.match(result.stderr, message)
      assert.doesNotMatch(result.stderr, /secret-sentinel|é|Traceback/)
    }
    assert.equal(host.sink.connections(), 0)
  })

  it("authenticates and never prints the password, not even when the server echoes it", async (t) => {
    const credentials = {
      ALERTS_SMTP_USERNAME: "synthetic-user",
      ALERTS_SMTP_PASSWORD: "synthetic-password-sentinel",
    }
    const token = Buffer.from("\u0000synthetic-user\u0000synthetic-password-sentinel")
    const accepted = await degraded(t)
    const sent = await accepted.evaluate(credentials)
    assert.equal(sent.status, 0, sent.stderr)
    assert.deepEqual(must(accepted.sink.mails[0]).auth, [token.toString("base64")])

    const rejected = await degraded(t, { rejectAuth: true })
    const refused = await rejected.evaluate(credentials)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /delivery failed \(SMTPAuthenticationError 535\)/)
    assert.ok(!refused.stderr.includes(token.toString("base64")))
    assert.doesNotMatch(refused.stderr + sent.stdout, /password-sentinel/)
  })

  it("exits 0 when the server resets the connection after accepting the message", async (t) => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const host = await degraded(t, { resetAfterQuit: true })
      const result = await host.evaluate()
      assert.equal(result.status, 0, result.stderr)
      assert.equal(host.sink.mails.length, 1)
    }
  })

  it("delivers through a slow server and again after a transient failure, once", async (t) => {
    const slow = await degraded(t, { delayMs: 400 })
    assert.equal((await slow.evaluate({ ALERTS_SMTP_TIMEOUT_MS: "1000" })).status, 0)
    assert.equal(slow.sink.mails.length, 1)

    const failing = await degraded(t, { failFirst: 2 })
    assert.equal((await failing.evaluate()).status, 1)
    await failing.run(1)
    assert.equal(failing.sink.mails.length, 0)
    await failing.run(3)
    assert.deepEqual(subjects(failing), ["[portfolio] [critical] disk-usage"])
  })
})

describe("external heartbeat (D-037, T18)", { concurrency: 4 }, () => {
  const SECRET = "secret-token-sentinel"
  const heartbeat = async (
    host: FakeHost,
    status = 200
  ): Promise<ProcessResult & { pings: string[] }> => {
    const pings: string[] = []
    const server = createServer((request, response) => {
      pings.push(request.url ?? "")
      response.writeHead(status).end("ok")
    })
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
    const { port } = server.address() as AddressInfo
    try {
      const result = await runProcess(
        process.execPath,
        [join(ALERTING, "heartbeat.mjs"), host.observation, host.evidence],
        { HEARTBEAT_URL: `http://127.0.0.1:${port}/ping/${SECRET}` }
      )
      assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET))
      return { ...result, pings }
    } finally {
      server.close()
    }
  }
  const healthyHost = async (t: TestContext): Promise<FakeHost> => {
    const host = await startHost(t)
    await host.observe()
    host.touchEvaluator(30)
    return host
  }

  it("pings only while the database, the API, the backups and the evaluator are healthy", async (t) => {
    const healthy = await heartbeat(await healthyHost(t))
    assert.equal(healthy.status, 0, healthy.stderr)
    assert.deepEqual(healthy.pings, [`/ping/${SECRET}`])

    const problems: Array<[string, (host: FakeHost) => unknown, RegExp]> = [
      ["paused database", (host) => (container(host, "postgres").status = "paused"), /database/],
      [
        "database refusing connections",
        (host) => (container(host, "postgres").health = "unhealthy"),
        /database/,
      ],
      [
        "API not ready",
        (host) => {
          container(host, "api-a").health = "unhealthy"
          container(host, "api-b").status = "exited"
        },
        /API/,
      ],
      [
        "overdue backup",
        (host) => host.recordJob("backup", { valid_until: host.now - 1 }),
        /backup/,
      ],
      ["no backup yet", (host) => host.writeEvidence("backup", undefined), /backup/],
      ["evaluator stopped", (host) => host.touchEvaluator(1_000), /evaluator/],
    ]
    for (const [name, apply, reason] of problems) {
      const host = await healthyHost(t)
      apply(host)
      await host.observe()
      const result = await heartbeat(host)
      assert.equal(result.status, 0, name)
      assert.deepEqual(result.pings, [], name)
      assert.match(result.stdout, reason, name)
    }

    const one = await healthyHost(t)
    container(one, "api-b").status = "exited"
    await one.observe()
    assert.equal((await heartbeat(one)).pings.length, 1, "one ready slot is enough")
  })

  it("judges each evidence file like the evaluator", async (t) => {
    const host = await startHost(t)
    const files = ["backup", "backup-verify", "erasure-export"]
    for (const evidenceCase of evidenceCases(Date.now() / 1000)) {
      const { file, name, valid, write } = evidenceCase
      const label = `${file}: ${name}`
      host.now = Date.now() / 1000
      host.recordJobs()
      for (const path of ["host.json", "evaluator.ok"]) {
        rmSync(join(host.observation, path), { recursive: true, force: true })
      }
      rmSync(join(host.directory, "state/state.json"), { force: true })
      await host.observe()
      host.touchEvaluator(30)
      const job = files.find((item) => file === `${item}.json`)
      const path = join(job ? host.evidence : host.observation, file)
      if (job) host.writeEvidence(job, undefined)
      else rmSync(path)
      write(path)

      const before = host.sink.mails.length
      const evaluation = await host.evaluate()
      assert.equal(evaluation.status, 0, `${label}: ${evaluation.stderr}`)
      assert.doesNotMatch(evaluation.stderr, /Traceback/, label)
      const mails = host.sink.mails.slice(before).map((mail) => mail.text)
      const result = await heartbeat(host)
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      if (valid) {
        assert.doesNotMatch(mails.join(), /is damaged/, label)
        assert.equal(result.pings.length, 1, `${label}: ${result.stdout}`)
      } else {
        assert.match(mails.join(), /code: stack-degraded\r\n[^]*detail: .* is damaged/, label)
        assert.deepEqual(result.pings, [], label)
        assert.match(result.stdout, /is damaged/, label)
      }
      rmSync(path, { recursive: true, force: true })
    }
  })

  it("does not ping on stale, missing or malformed evidence", async (t) => {
    const stale = await healthyHost(t)
    stale.now -= 1_000
    await stale.observe()
    assert.match((await heartbeat(stale)).stdout, /host state is stale/)
    const malformed = await healthyHost(t)
    writeFileSync(join(malformed.observation, "host.json"), "{")
    assert.deepEqual((await heartbeat(malformed)).pings, [])
  })

  it("validates the provider URL, reports a rejection and never prints the secret", async (t) => {
    const host = await healthyHost(t)
    const rejected = await heartbeat(host, 503)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /rejected \(status 503\)/)
    for (const [env, message] of [
      [{}, /HEARTBEAT_URL is required/],
      [{ HEARTBEAT_URL: `http://heartbeat.example.test/${SECRET}` }, /must use HTTPS/],
      [{ HEARTBEAT_URL: `https://user:x@example.test/${SECRET}` }, /HEARTBEAT_URL is invalid/],
      [{ HEARTBEAT_URL: `not a url ${SECRET}` }, /HEARTBEAT_URL is invalid/],
      [{ HEARTBEAT_URL: "https://example.test", HEARTBEAT_PROVIDER: "Bad Name" }, /PROVIDER/],
    ] as const) {
      const result = await runProcess(
        process.execPath,
        [join(ALERTING, "heartbeat.mjs"), host.observation, host.evidence],
        env
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, message)
      assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET))
    }
  })
})

describe("host env examples (P3s)", () => {
  const names = (file: string): string[] =>
    [...readFileSync(join(ENV_EXAMPLES, file), "utf8").matchAll(/^([A-Z0-9_]+)=/gm)].map(
      ([, name]) => must(name)
    )

  it("documents exactly the variables that the evaluator and the heartbeat read", () => {
    const read = (file: string, pattern: RegExp): string[] => [
      ...new Set(readFileSync(join(ALERTING, file), "utf8").match(pattern)),
    ]
    assert.deepEqual(
      names("alerts.env.example").sort(),
      read("evaluator.py", /(?<=")ALERTS_[A-Z_]+(?=")/g).sort()
    )
    assert.deepEqual(
      names("heartbeat.env.example").sort(),
      read("heartbeat.mjs", /(?<=env\.)HEARTBEAT_[A-Z_]+/g).sort()
    )
  })

  it("documents every variable that the SigNoz services and the retention job read", () => {
    const documented = names("signoz.env.example")
    const compose = readFileSync(
      resolve(import.meta.dirname, "../../compose.production.yml"),
      "utf8"
    )
    const retention = readFileSync(join(ALERTING, "../signoz/apply-retention.mjs"), "utf8")
    const used = new Set([
      ...[...compose.matchAll(/\$\{(SIGNOZ_[A-Z_]+)/g)].map(([, name]) => must(name)),
      ...must(retention.match(/SIGNOZ_RETENTION_[A-Z]+_DAYS/g)),
    ])
    const internal = /_IMAGE$|^SIGNOZ_UI_SOCKET_PATH$/
    assert.deepEqual(documented.sort(), [...used].filter((name) => !internal.test(name)).sort())
  })
})
