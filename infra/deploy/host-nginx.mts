// Nginx adapter for a machine that runs more than one Nginx: other services of the host, containers
// (whose processes the host also lists) and other masters. Everything is decided from the processes
// themselves, because the title "nginx: worker process" is the same for all of them.
//
// The master is the process that the PID file names, and it is only accepted when it runs the
// configured file in this PID namespace and, when set, in the configured control group: a stale or
// wrong PID file must never lead to a signal. Its workers are its children, those of the masters that
// a binary upgrade relates to it, and the ones that a dead master left behind in the same control
// group, which still serve what they loaded. Nginx overwrites its environment with the title, so the
// environment of a process tells nothing.
import { spawn } from "node:child_process"

import type { CommandResult, NginxController, NginxWorkerGeneration } from "./nginx.mts"
import { masterIsIdle } from "./runtime.mts"

// The file that Nginx reads when it is started without -c.
const DEFAULT_CONFIG = "/etc/nginx/nginx.conf"
const DEFAULT_TIMEOUT_MS = 60_000

export type HostNginxOptions = {
  readonly binary: string
  // Main configuration of the instance, exactly as its master received it.
  readonly configPath: string
  readonly pidFile: string
  // For example /system.slice/nginx.service. Without it any control group is accepted.
  readonly cgroup?: string
  // Runs the commands somewhere else, for example in a container that stands for the host.
  readonly command?: readonly string[]
}

export type NginxProcess = {
  readonly pid: number
  readonly parent: number
  // Number of nested PID namespaces that the process has from here: 1 is this one.
  readonly depth: number
  readonly cgroup: string
  readonly title: string
}

// The state of the master is read before the process list: every worker forked by a configuration
// cycle that had finished by then is already in the list.
const INSPECT = `
master=$(cat "$1") || exit 1
case "$master" in ''|*[!0-9]*) echo "it has no PID" >&2; exit 1;; esac
echo "MASTER|$master"
grep -E '^(SigPnd|ShdPnd|SigBlk):' "/proc/$master/status" || exit 1
ps -eo pid,ppid,args | while read -r pid parent title; do
  case "$title" in "nginx: "*) ;; *) continue;; esac
  depth=$(sed -n 's/^NSpid://p' "/proc/$pid/status" 2>/dev/null | wc -w)
  cgroup=$(cat "/proc/$pid/cgroup" 2>/dev/null | tr '\\n' ' ')
  if [ -d "/proc/$pid" ]; then echo "PROCESS|$pid|$parent|$((depth))|$cgroup|$title"; fi
done
`

// Tests the file first, as `nginx -s reload` does, and signals the PID that was identified.
const RELOAD = `
"$1" -t -q -c "$2" || exit 1
[ "$(cat "$3")" = "$4" ] || { echo "the Nginx master was replaced" >&2; exit 1; }
kill -HUP "$4"
`

const isMaster = ({ title }: NginxProcess): boolean => title.startsWith("nginx: master process")
const isWorker = ({ title }: NginxProcess): boolean => title.startsWith("nginx: worker process")

const configOf = (title: string): string | undefined => {
  const args = title.split(/\s+/)
  const index = args.findIndex((arg) => arg.startsWith("-c"))
  if (index >= 0) return args[index] === "-c" ? args[index + 1] : args[index]?.slice(2)
  return args.some((arg) => arg.startsWith("-p")) ? undefined : DEFAULT_CONFIG
}

export const identifyMaster = (
  masterPid: number,
  processes: readonly NginxProcess[],
  { configPath, cgroup, pidFile }: Pick<HostNginxOptions, "configPath" | "cgroup" | "pidFile">
): NginxProcess => {
  const refuse = (reason: string) => new Error(`${pidFile} names process ${masterPid}, ${reason}`)
  const master = processes.find(({ pid }) => pid === masterPid)
  if (!master || !isMaster(master)) throw refuse("which is not an Nginx master")
  if (master.depth !== 1) throw refuse("which runs in another PID namespace")
  const config = configOf(master.title)
  if (config !== configPath) {
    throw refuse(`which runs ${config ?? "an unknown file"} instead of ${configPath}`)
  }
  if (cgroup && !master.cgroup.split(" ").some((entry) => entry.endsWith(`:${cgroup}`))) {
    throw refuse(`which is not in the control group ${cgroup}`)
  }
  return master
}

export const workersOf = (
  master: NginxProcess,
  processes: readonly NginxProcess[]
): readonly NginxProcess[] => {
  // Any other depth would be the process of a container.
  const local = processes.filter(({ depth }) => depth === 1)
  const masters = new Map(local.filter(isMaster).map((entry) => [entry.pid, entry]))
  const descendsFrom = (entry: NginxProcess, ancestor: number): boolean => {
    for (let current = masters.get(entry.parent); current; current = masters.get(current.parent)) {
      if (current.pid === ancestor) return true
    }
    return false
  }
  // During a binary upgrade the new master is a child of the old one, with the same arguments, and
  // both have workers. Parentage alone is not enough: an init process adopts strangers.
  const related = new Set(
    [...masters.values()]
      .filter(
        (entry) =>
          entry.pid === master.pid ||
          (configOf(entry.title) === configOf(master.title) &&
            (descendsFrom(entry, master.pid) || descendsFrom(master, entry.pid)))
      )
      .map(({ pid }) => pid)
  )
  return local.filter(
    (entry) =>
      isWorker(entry) &&
      (related.has(entry.parent) || (!masters.has(entry.parent) && entry.cgroup === master.cgroup))
  )
}

const parseProcesses = (output: string): NginxProcess[] =>
  output.split("\n").flatMap((line) => {
    const [kind, pid, parent, depth, cgroup = "", ...title] = line.split("|")
    if (kind !== "PROCESS") return []
    const entry = {
      pid: Number(pid),
      parent: Number(parent),
      depth: Number(depth),
      cgroup: cgroup.trim(),
      title: title.join("|"),
    }
    // Leaving out a process that exists and cannot be read could hide a worker of ours.
    if (entry.depth < 1 || entry.cgroup === "") {
      throw new Error(`cannot read the namespace and control group of process ${pid}`)
    }
    return [entry]
  })

export class HostNginxController implements NginxController {
  private readonly options: HostNginxOptions

  constructor(options: HostNginxOptions) {
    this.options = options
  }

  private run(args: readonly string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CommandResult> {
    const [command = "", ...rest] = [...(this.options.command ?? []), ...args]
    const env = { ...process.env }
    delete env.DOCKER_HOST
    return new Promise((resolve, reject) => {
      const child = spawn(command, rest, { env, stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        // A grandchild may keep the pipes open; do not wait for it.
        child.stdout.destroy()
        child.stderr.destroy()
        reject(new Error(`${args[0]} timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      child.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (status) => {
        clearTimeout(timer)
        resolve({ ok: status === 0, output: output.trim() })
      })
    })
  }

  async testCandidate(configPath: string, timeoutMs?: number): Promise<CommandResult> {
    return this.run([this.options.binary, "-t", "-c", configPath], timeoutMs)
  }

  async testActive(timeoutMs?: number): Promise<CommandResult> {
    return this.testCandidate(this.options.configPath, timeoutMs)
  }

  async reload(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CommandResult> {
    const { binary, configPath, pidFile } = this.options
    const deadline = Date.now() + timeoutMs
    let masterPid: number
    try {
      masterPid = (await this.workers(timeoutMs)).masterPid
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
    return this.run(
      ["sh", "-c", RELOAD, "sh", binary, configPath, pidFile, String(masterPid)],
      Math.max(1, deadline - Date.now())
    )
  }

  async workers(timeoutMs?: number): Promise<NginxWorkerGeneration> {
    const { pidFile } = this.options
    const { ok, output } = await this.run(["sh", "-c", INSPECT, "sh", pidFile], timeoutMs)
    if (!ok) throw new Error(`cannot inspect the Nginx master of ${pidFile}: ${output}`)
    const processes = parseProcesses(output)
    const masterPid = Number(/^MASTER\|(\d+)$/m.exec(output)?.[1])
    const workers = workersOf(identifyMaster(masterPid, processes, this.options), processes)
    return {
      masterPid,
      masterIdle: masterIsIdle(output),
      workerPids: workers.map(({ pid }) => pid),
      activeWorkerPids: workers
        .filter(({ title }) => !title.includes("shutting down"))
        .map(({ pid }) => pid),
    }
  }
}
