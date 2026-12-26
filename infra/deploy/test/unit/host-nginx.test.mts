import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { identifyMaster, workersOf, type NginxProcess } from "../../host-nginx.mts"

const CGROUP = "0::/system.slice/nginx.service"
const process = (
  pid: number,
  parent: number,
  title: string,
  change: Partial<NginxProcess> = {}
): NginxProcess => ({ pid, parent, depth: 1, cgroup: CGROUP, title: `nginx: ${title}`, ...change })

const DEBIAN = "master process /usr/sbin/nginx -g daemon on; master_process on;"
const options = {
  configPath: "/etc/nginx/nginx.conf",
  pidFile: "/run/nginx.pid",
  cgroup: "/system.slice/nginx.service",
}

describe("identity of the Nginx master", () => {
  it("accepts the unit of the distribution, which names no configuration file", () => {
    const master = process(10, 1, DEBIAN)
    assert.equal(identifyMaster(10, [master], options), master)
    const explicit = process(10, 1, "master process nginx -c /etc/nginx/nginx.conf")
    assert.equal(identifyMaster(10, [explicit], options), explicit)
  })

  it("refuses any process that is not provably this instance", () => {
    const cases: readonly (readonly [NginxProcess, RegExp])[] = [
      [process(10, 1, "worker process"), /not an Nginx master/],
      [process(11, 1, DEBIAN), /not an Nginx master/],
      [process(10, 1, DEBIAN, { depth: 2 }), /another PID namespace/],
      [process(10, 1, "master process nginx -c /srv/nginx.conf"), /runs \/srv\/nginx.conf/],
      [process(10, 1, "master process nginx -c/srv/nginx.conf"), /runs \/srv\/nginx.conf/],
      [process(10, 1, "master process nginx -p /srv"), /runs an unknown file/],
      [process(10, 1, DEBIAN, { cgroup: "0::/system.slice/nginx.service.d" }), /control group/],
      [process(10, 1, DEBIAN, { cgroup: "0::/user.slice/x.scope" }), /control group/],
    ]
    for (const [master, reason] of cases) {
      assert.throws(() => identifyMaster(10, [master], options), reason, master.title)
    }
  })
})

describe("workers of one instance", () => {
  const master = process(10, 1, DEBIAN)
  const pidsOf = (...others: readonly NginxProcess[]) =>
    workersOf(master, [master, process(11, 10, "worker process"), ...others]).map(({ pid }) => pid)

  it("leaves out other masters, also one that became a child of this one", () => {
    assert.deepEqual(
      pidsOf(
        process(20, 10, "master process nginx -c /srv/nginx.conf"),
        process(21, 20, "worker process"),
        process(30, 1, "master process nginx -c /etc/nginx/nginx.conf", { depth: 2 }),
        process(31, 30, "worker process", { depth: 2 }),
        process(32, 1, "worker process", { depth: 2 }),
        process(12, 10, "cache manager process")
      ),
      [11]
    )
  })

  it("keeps the ones of both masters of a binary upgrade, in either direction", () => {
    for (const parents of [[1, 10] as const, [20, 1] as const]) {
      const [own, upgraded] = [{ ...master, parent: parents[0] }, process(20, parents[1], DEBIAN)]
      const all = [
        own,
        upgraded,
        process(11, 10, "worker process"),
        process(21, 20, "worker process"),
      ]
      assert.deepEqual(
        workersOf(own, all).map(({ pid }) => pid),
        [11, 21]
      )
    }
  })

  it("keeps an abandoned one of its control group, and no other", () => {
    assert.deepEqual(
      pidsOf(
        process(40, 1, "worker process is shutting down"),
        process(41, 1, "worker process", { cgroup: "0::/user.slice/x.scope" })
      ),
      [11, 40]
    )
  })
})
