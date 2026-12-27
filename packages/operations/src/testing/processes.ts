import { spawn, spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"

export type Finished = { status: number | null; stdout: string; stderr: string }

// The live processes of the family of a process and the groups that they are in. A zombie is not
// live: it only waits to be collected.
const familyOf = (root: number): Array<{ pid: number; group: number }> => {
  const processes = readdirSync("/proc").flatMap((pid) => {
    try {
      const stat = /^\d+$/.test(pid) ? readFileSync(`/proc/${pid}/stat`, "utf8") : ""
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      return stat === "" || fields[0] === "Z"
        ? []
        : [{ pid: Number(pid), parent: Number(fields[1]), group: Number(fields[2]) }]
    } catch {
      return []
    }
  })
  const members = new Set([root])
  for (let size = 0; size !== members.size; ) {
    size = members.size
    for (const { pid, parent } of processes) if (members.has(parent)) members.add(pid)
  }
  return processes.filter(({ pid }) => members.has(pid))
}
const groupsUnder = (root: number): Set<number> => new Set(familyOf(root).map(({ group }) => group))

const MAX_OUTPUT = 8 * 1024 * 1024

// Runs a program in a process group of its own. At the deadline everything below it is killed, and
// when it ends by itself, the rest of its group: a descendant that loops can hold neither the test
// nor the CPU.
export const runGroup = (
  command: string,
  args: readonly string[],
  options: {
    timeout: number
    env?: NodeJS.ProcessEnv
    cwd?: string
    input?: string
  }
): Promise<Finished & { pid: number }> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const kill = (group: number): void => {
      try {
        process.kill(-group, "SIGKILL")
      } catch {
        // Nothing is left of the group.
      }
    }
    const killAll = (): void => {
      for (const group of groupsUnder(child.pid!)) kill(group)
    }
    const deadline = setTimeout(killAll, options.timeout)
    let stdout = ""
    let stderr = ""
    // What comes after the limit is lost, and the program is killed as at the deadline.
    const keep = (text: string, chunk: string): string => {
      if (text.length < MAX_OUTPUT) return text + chunk
      killAll()
      return text
    }
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout = keep(stdout, chunk)))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = keep(stderr, chunk)))
    child.stdin.on("error", () => undefined).end(options.input ?? "")
    child.on("error", (error) => {
      clearTimeout(deadline)
      reject(error)
    })
    child.on("exit", () => kill(child.pid!))
    // The signal is given, not always delivered: the answer waits until nothing of the family is left.
    let closed: { status: number | null } | null = null
    const settle = (): void => {
      const group = child.pid!
      for (const one of groupsUnder(group)) kill(one)
      if (familyOf(group).length > 0) return void setTimeout(settle, 20)
      clearTimeout(deadline)
      resolve({ ...closed!, stdout, stderr, pid: group })
    }
    child.on("close", (status) => {
      closed = { status }
      settle()
    })
  })

// The client of Docker passes SIGTERM on and waits, so a test only gets rid of it with SIGKILL. The
// container stays: it carries the label of its test, and goes away with it.
export const DOCKER_DEADLINE = { timeout: 120_000, killSignal: "SIGKILL" } as const
export const removeContainers = (label: string): void => {
  const docker = (...args: string[]) =>
    spawnSync("docker", ["--context", process.env.PORTFOLIO_DOCKER_CONTEXT ?? "missing", ...args], {
      encoding: "utf8",
      ...DOCKER_DEADLINE,
    })
  const ids = docker("ps", "-aq", "--filter", `label=${label}`).stdout.split("\n").filter(Boolean)
  if (ids.length > 0) docker("rm", "-f", "-v", ...ids)
}
