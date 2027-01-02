// What the real proofs of the start guard have in common (Spec 004, 8.5, B2, F7): the machine with its own
// Docker, a client that writes down each call with the clock of the kernel, and what the guard, systemd
// and the record say after an action. The times are only read by the tests: the product measures nothing.
import assert from "node:assert/strict"

import { DockerHost, GUARD, ORIGIN, POSTGRES_IMAGE, RECORD } from "./docker-host.mts"
import { waitFor } from "./fixture.mts"

export const FORWARDER = "portfolio-signoz-ui-forwarder.service"
export const BACKUP = "portfolio-backup.service"
export const PENDING = 76

// Calls of the client, by what the guard asks with them.
export const PROBE = '*" run --rm "*'
export const UP = '*" compose "*" up -d --pull never "*'
export const HEALTH = '*" --filter health=healthy "*'
export const STOP = '*" --context default stop "*'
// What ends the guard as a crash does. It calls these clients itself, so it is their parent.
export const CRASH = "kill -9 $PPID"
// Keeps the client of a start after its requests, as one that does not listen, until it is ended.
export const DEAF = `trap '' TERM INT HUP
    "$real" "$@"
    : > /root/held
    exec sleep 600`
// A container of someone else on the volume of the database. It does not listen to a stop, so Docker waits
// its whole time and then ends it.
export const intruder = (name: string, options = ""): string =>
  `$real run --detach --name ${name} --network none ${options} --entrypoint sleep \
      --mount type=volume,src=${ORIGIN},dst=/data,readonly,volume-nocopy \
      ${POSTGRES_IMAGE} 3600 </dev/null >/dev/null`

const LOGGED = `"$real" "$@" && status=0 || status=$?
read -r ended _ < /proc/uptime
printf '%s %s %s %s\\n' "$began" "$ended" "$status" "$*" >> /root/calls
exit $status`
const ASKED = `  *) ;;
esac
read -r began _ < /proc/uptime
printf '%s %s\\n' "$began" "$*" >> /root/asked
case " $* " in
`

export type Call = { began: number; ended: number; status: number; text: string }
export type Attempt = { attempt: string; stage: string; boot: string }
export type Action = "start" | "reload"
export type Ended = {
  // Of the command, and of the process of the guard, as systemd tells it.
  status: number | null
  code: number
  said: string[]
  // Of the whole entry, in seconds.
  took: number
}

export class GuardedHost extends DockerHost {
  override install(): void {
    const own = '#!/bin/sh\n[ -e /usr/bin/docker.real ] || exec /usr/bin/docker "$@"\n'
    this.write("root/own/docker", `${own}exec /usr/bin/docker.real "$@"\n`, 0o755)
    super.install([FORWARDER, BACKUP])
    this.run(": > /root/calls; : > /root/asked")
    this.watch()
    this.createDatabase()
  }

  // What the test itself asks of Docker is not written down with the calls of the guard.
  override run(script: string, allowFailure = false): ReturnType<DockerHost["run"]> {
    return super.run(`PATH=/root/own:$PATH\n${script}`, allowFailure)
  }

  // Every call is written down, and `cases` is what happens before the real client.
  watch(cases = ""): void {
    this.replaceClient(`${ASKED}${cases}`, LOGGED)
  }

  forget(): void {
    this.run(": > /root/calls; : > /root/asked; rm -f /root/held /root/release")
  }

  // What the client was asked, also by who never got its answer.
  asked(): string[] {
    return this.run("cut -d ' ' -f 2- /root/asked").stdout.split("\n").filter(Boolean)
  }

  calls(): Call[] {
    return this.run("cat /root/calls")
      .stdout.split("\n")
      .filter(Boolean)
      .map((line) => {
        const [began = "", ended = "", status = "", ...text] = line.split(" ")
        return {
          ...{ began: Number(began), ended: Number(ended), status: Number(status) },
          text: text.join(" "),
        }
      })
  }

  attempt(): Attempt | undefined {
    const { status, stdout } = this.run(`/usr/bin/python3 -I -B ${GUARD} status`, true)
    if (status === 0) return undefined
    assert.equal(status, PENDING, stdout)
    const told = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(stdout)?.[1] ?? ""
    return { attempt: told("attempt"), stage: told("stage"), boot: told("boot") }
  }

  record(): string {
    return this.run(`cat ${RECORD}`).stdout
  }

  cursor(): string {
    const { stdout } = this.run("journalctl --lines 0 --show-cursor")
    const cursor = /cursor: (\S+)/.exec(stdout)?.[1]
    assert.ok(cursor, "only what comes after it counts")
    return cursor
  }

  journal(cursor: string): string {
    return this.run(
      `journalctl --no-pager --output cat --after-cursor '${cursor}' --unit portfolio.service`
    ).stdout
  }

  // The fixed lines of the guards, and no word of anything else.
  async said(cursor: string, last: RegExp): Promise<string[]> {
    const lines = () =>
      this.journal(cursor)
        .split("\n")
        .filter((line) => /^(?:start guard|release images|postgres volume): /.test(line))
    await waitFor(() => lines().some((line) => last.test(line)) || undefined).catch(() => undefined)
    const said = lines()
    assert.ok(
      said.some((line) => last.test(line)),
      `the guard says ${last.source}, and not ${JSON.stringify(said)}`
    )
    return said
  }

  uptime(): number {
    return Number(this.run("cut -d ' ' -f 1 /proc/uptime").stdout)
  }

  // The status of the guard in its last entry, or 128 and the signal that ended it.
  code(action: Action): number {
    const property = action === "start" ? "ExecStart" : "ExecReload"
    const { stdout } = this.run(`systemctl show --property ${property} portfolio.service`)
    const [, how, status] = / code=(\w+) ; status=(\d+)/.exec(stdout) ?? []
    assert.ok(how && status, stdout)
    return how === "exited" ? Number(status) : 128 + Number(status)
  }

  act(action: Action): { status: number | null; code: number; took: number } {
    const { status, stdout } = this.run(
      `
systemctl reset-failed portfolio.service 2>/dev/null || :
read -r began _ < /proc/uptime
systemctl ${action} portfolio.service >/dev/null 2>&1 && status=0 || status=$?
read -r ended _ < /proc/uptime
echo "$began $ended"
exit $status`,
      true
    )
    const [began = NaN, ended = NaN] = stdout.split(" ").map(Number)
    return { status, code: this.code(action), took: ended - began }
  }

  succeeds(action: Action): { took: number } {
    const { status, code, took } = this.act(action)
    assert.deepEqual([status, code], [0, 0], `${action}: ${this.run("journalctl -n 20").stdout}`)
    assert.equal(this.attempt(), undefined, "a start that was confirmed leaves no record")
    return { took }
  }

  // Waits for what Docker may still be doing for a client that is gone.
  async isStill(): Promise<void> {
    let last = this.containers()
    await waitFor(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        const now = this.containers()
        const same = now === last
        last = now
        return same || undefined
      },
      60_000,
      "containers that no longer change"
    )
  }

  // An entry that leaves the same record and asks nothing of Docker.
  async isRefused(action: Action): Promise<void> {
    await this.isStill()
    const pending = this.attempt()
    assert.ok(pending)
    const [record, before] = [this.record(), this.containers()]
    this.forget()
    const cursor = this.cursor()
    const { status, code } = this.act(action)
    assert.notEqual(status, 0)
    assert.equal(code, PENDING)
    const { attempt, stage } = pending
    assert.deepEqual(await this.said(cursor, /nothing was started$/), [
      `start guard: a previous start was not confirmed (attempt ${attempt}, stage ${stage}): nothing was started`,
    ])
    assert.deepEqual(this.asked(), [], "no call to Docker")
    assert.equal(this.record(), record)
    assert.equal(this.containers(), before)
  }

  // What the operator asks in the same boot, when a request may still act.
  isNotReconciled(): void {
    const pending = this.attempt()
    assert.ok(pending)
    const record = this.record()
    const { status, stderr } = this.run(
      `/usr/bin/python3 -I -B ${GUARD} reconcile ${pending.attempt}`,
      true
    )
    const says = `attempt ${pending.attempt} may still have a request in this boot: the start stays suspended`
    assert.deepEqual([status, stderr], [PENDING, `start guard: ${says}`])
    assert.equal(this.record(), record)
  }

  // Asks for an entry and goes on, for what happens in the middle of it.
  begin(action: Action): void {
    this.forget()
    this.run(`
systemctl reset-failed portfolio.service 2>/dev/null || :
systemctl --no-block ${action} portfolio.service`)
  }

  async ends(): Promise<void> {
    await waitFor(
      () => this.run("systemctl list-jobs --no-legend").stdout === "" || undefined,
      300_000,
      "the end of the entry"
    )
  }

  // What the client of Docker never said, in any place where someone could read it.
  isQuiet(cursor: string, word: string): void {
    assert.ok(!this.journal(cursor).includes(word), "no word of the client is told")
  }

  async waitFor(path: string, limit = 120_000): Promise<void> {
    await waitFor(() => this.run(`test -e ${path}`, true).status === 0 || undefined, limit, path)
  }

  isActive(unit = "portfolio.service"): string {
    return this.run(`systemctl is-active ${unit}`, true).stdout
  }
}
