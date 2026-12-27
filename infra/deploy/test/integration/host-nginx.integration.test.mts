import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"

import { HostNginxController } from "../../host-nginx.mts"
import { NGINX_IMAGE, docker, dockerContext, uniqueName, waitFor } from "../helpers/deploy-env.mts"

// Several real Nginx instances that see each other's processes, as on the shared host. All of them
// live in disposable containers: "ours" and "other" side by side, "nested" in a PID namespace of its
// own, as a container looks from the host, and "guest" in another control group.
const configOf = (name: string, port: number, workers: number) => `worker_processes ${workers};
pid /instances/${name}/nginx.pid;
error_log /dev/null;
events {}
http {
  access_log off;
  server {
    listen ${port};
    location / { return 200 ${name}; }
    location /slow { root /instances; limit_rate 1k; }
  }
}
`

const machine = async (t: TestContext) => {
  const container = uniqueName("host-nginx")
  t.after(() => docker(["rm", "-f", "-v", container], { allowFailure: true }))
  docker([
    ...["run", "-d", "--init", "--name", container],
    ...["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"],
    ...["--entrypoint", "sleep", NGINX_IMAGE, "600"],
  ])
  const sh = (script: string, allowFailure = false) =>
    docker(["exec", container, "sh", "-c", script], { allowFailure }).stdout.trim()
  const configure = (name: string, port: number, workers: number) =>
    sh(
      `mkdir -p /instances/${name} && cat > /instances/${name}/nginx.conf <<'EOF'\n${configOf(name, port, workers)}EOF`
    )
  sh("mkdir -p /instances && head -c 400000 /dev/zero > /instances/slow")
  configure("ours", 8081, 2)
  configure("other", 8082, 3)
  const start = (name: string) => sh(`/usr/sbin/nginx -c /instances/${name}/nginx.conf`)
  start("ours")
  start("other")
  const controller = (options: { readonly pidFile?: string; readonly cgroup?: string } = {}) =>
    new HostNginxController({
      command: ["docker", "--context", dockerContext(), "exec", container],
      binary: "/usr/sbin/nginx",
      configPath: "/instances/ours/nginx.conf",
      pidFile: "/instances/ours/nginx.pid",
      ...options,
    })
  const master = (name: string) => Number(sh(`cat /instances/${name}/nginx.pid`))
  const children = (pid: number) =>
    sh(`ps -eo pid,ppid,args`)
      .split("\n")
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+nginx: worker process/.exec(line)
        return match && Number(match[2]) === pid ? [Number(match[1])] : []
      })
  // Keeps a worker of the instance busy for minutes.
  const stream = async (port: number) => {
    docker(["exec", "-d", container, "wget", "-qO", "/dev/null", `http://127.0.0.1:${port}/slow`])
    await waitFor(
      () =>
        sh(`netstat -tn | grep ':${port} .*ESTABLISHED'`, true).includes("ESTABLISHED")
          ? true
          : undefined,
      10_000,
      "slow stream"
    )
  }
  const reloaded = async (name: string) => {
    const before = children(master(name))
    sh(`kill -HUP ${master(name)}`)
    await waitFor(
      () => (children(master(name)).some((pid) => !before.includes(pid)) ? true : undefined),
      10_000,
      `reload of ${name}`
    )
    return before
  }
  return { container, sh, configure, start, controller, master, children, stream, reloaded }
}

const sorted = (pids: readonly number[] | undefined) => [...(pids ?? [])].sort((a, b) => a - b)

describe("the controller of a shared host sees one Nginx instance", { timeout: 300_000 }, () => {
  it("counts only its own workers, whatever another instance or a container does", async (t) => {
    const m = await machine(t)
    m.configure("nested", 8083, 2)
    docker([
      ...["exec", "-d", m.container, "unshare", "-p", "-f"],
      ...["/usr/sbin/nginx", "-c", "/instances/nested/nginx.conf", "-g", "daemon off;"],
    ])
    await waitFor(() => (m.sh("ps -eo args").includes("nested") ? true : undefined))
    // The other instance reloads and keeps an old worker busy, which is not ours to wait for.
    await m.stream(8082)
    await m.reloaded("other")
    await waitFor(() => (m.sh("ps -eo args").includes("shutting down") ? true : undefined))

    const seen = await m.controller().workers()
    const own = m.children(m.master("ours"))
    assert.equal(own.length, 2)
    assert.equal(seen.masterPid, m.master("ours"))
    assert.equal(seen.masterIdle, true)
    assert.deepEqual(sorted(seen.workerPids), sorted(own))
    assert.deepEqual(sorted(seen.activeWorkerPids), sorted(own))
  })

  it("reloads and validates only its own instance", async (t) => {
    const m = await machine(t)
    const controller = m.controller()
    const [own, other] = [m.children(m.master("ours")), m.children(m.master("other"))]
    await m.stream(8081)
    assert.deepEqual(await controller.reload(), { ok: true, output: "" })
    const seen = await waitFor(async () => {
      const current = await controller.workers()
      const replaced = current.activeWorkerPids?.every((pid) => !own.includes(pid))
      return current.masterIdle && replaced ? current : undefined
    })
    assert.equal(seen.activeWorkerPids?.length, 2)
    assert.equal(
      seen.workerPids.filter((pid) => own.includes(pid)).length,
      1,
      "the busy one stays listed while it leaves"
    )
    assert.deepEqual(m.children(m.master("other")), other)

    assert.equal((await controller.testActive()).ok, true)
    assert.equal((await controller.testCandidate("/instances/other/nginx.conf")).ok, true)
    m.sh("echo 'broken' >> /instances/ours/nginx.conf")
    const refused = await controller.reload()
    assert.equal(refused.ok, false)
    assert.match(refused.output, /broken|unexpected end of file/)
    assert.equal((await controller.testActive()).ok, false)
    assert.deepEqual(
      sorted((await controller.workers()).activeWorkerPids),
      sorted(seen.activeWorkerPids)
    )
  })

  it("never signals the instance that a wrong or stale PID file names", async (t) => {
    const m = await machine(t)
    const other = m.children(m.master("other"))
    m.sh("sleep 500 & echo $! > /instances/unrelated.pid; : > /instances/empty.pid")
    m.sh("echo 99999 > /instances/dead.pid")
    for (const [pidFile, reason] of [
      ["/instances/other/nginx.pid", /runs \/instances\/other\/nginx\.conf/],
      ["/instances/unrelated.pid", /is not an Nginx master/],
      ["/instances/dead.pid", /cannot inspect/],
      ["/instances/empty.pid", /no PID/],
      ["/instances/absent.pid", /cannot inspect/],
    ] as const) {
      const controller = m.controller({ pidFile })
      await assert.rejects(() => controller.workers(), reason, pidFile)
      const reload = await controller.reload()
      assert.equal(reload.ok, false, pidFile)
      assert.match(reload.output, reason)
    }
    await assert.rejects(
      () => m.controller({ cgroup: "/system.slice/nginx.service" }).workers(),
      /control group/
    )
    assert.deepEqual(m.children(m.master("other")), other)
  })

  it("keeps listing the workers that a killed master of the instance left serving", async (t) => {
    const m = await machine(t)
    await m.stream(8081)
    const before = await m.reloaded("ours")
    const left = await waitFor(() => {
      const leaving = m.children(m.master("ours")).filter((pid) => before.includes(pid))
      return leaving.length === 1 ? leaving : undefined
    })
    const [active, dead] = [m.children(m.master("ours")), m.master("ours")]
    m.sh(`kill -9 ${dead}`)
    for (const pid of active) if (!left.includes(pid)) m.sh(`kill -9 ${pid}`)
    await assert.rejects(() => m.controller().workers(), /cannot inspect|is not an Nginx master/)
    m.start("ours")
    const seen = await waitFor(async () => {
      const current = await m.controller().workers()
      return current.masterPid !== dead && current.activeWorkerPids?.length === 2
        ? current
        : undefined
    })
    assert.deepEqual(
      seen.workerPids.filter((pid) => !seen.activeWorkerPids?.includes(pid)),
      left
    )
  })

  it("does not take the abandoned workers of another control group for its own", async (t) => {
    const m = await machine(t)
    m.configure("guest", 8084, 2)
    const guest = uniqueName("guest-nginx")
    t.after(() => docker(["rm", "-f", "-v", guest], { allowFailure: true }))
    docker([
      ...["run", "-d", "--name", guest, "--pid", `container:${m.container}`],
      ...["--entrypoint", "sleep", NGINX_IMAGE, "600"],
    ])
    const config = m.sh("cat /instances/guest/nginx.conf")
    docker([
      ...["exec", guest, "sh", "-c"],
      `mkdir -p /instances/guest && printf '%s' "$1" > /instances/guest/nginx.conf && /usr/sbin/nginx -c /instances/guest/nginx.conf`,
      ...["sh", config],
    ])
    const pid = Number(docker(["exec", guest, "cat", "/instances/guest/nginx.pid"]).stdout)
    const abandoned = m.children(pid)
    assert.equal(abandoned.length, 2)
    const own = sorted(m.children(m.master("ours")))
    assert.deepEqual(sorted((await m.controller().workers()).workerPids), own)
    docker(["exec", guest, "kill", "-9", String(pid)])
    await waitFor(() => (m.children(pid).length === 0 ? true : undefined))
    assert.match(m.sh("ps -eo pid,args"), new RegExp(`^\\s*${abandoned[0]} nginx: worker`, "m"))
    assert.deepEqual(sorted((await m.controller().workers()).workerPids), own)
  })

  it("lists the workers of both masters during a binary upgrade", async (t) => {
    const m = await machine(t)
    const [old, before] = [m.master("ours"), m.children(m.master("ours"))]
    m.sh(`kill -USR2 ${old}`)
    await waitFor(() => (m.master("ours") !== old ? true : undefined), 10_000, "new master")
    const seen = await waitFor(async () => {
      const current = await m.controller().workers()
      return current.workerPids.length === 4 ? current : undefined
    })
    assert.equal(seen.masterPid, m.master("ours"))
    assert.deepEqual(sorted(seen.workerPids), sorted([...before, ...m.children(m.master("ours"))]))
  })
})
