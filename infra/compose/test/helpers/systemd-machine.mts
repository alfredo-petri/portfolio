// A disposable container with a real systemd as PID 1, for the versioned units. The systemd and the
// Docker of the host are never touched. A test chooses the stand-ins, or the stage with its own
// Docker engine.
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { ROOT } from "./compose.mts"
import {
  cleanEnv,
  docker,
  dockerContext,
  removeDirectory,
  sandbox,
  uniqueName,
  waitFor,
} from "./fixture.mts"

export const SYSTEMD_FIXTURE = join(ROOT, "infra/compose/test/fixtures/systemd")

export class SystemdMachine {
  readonly name: string
  readonly directory: string
  // Files to copy into the machine, from its root.
  readonly tree: string
  protected readonly image: string
  protected readonly stage: string
  protected readonly options: readonly string[]
  // Of one script, in milliseconds.
  protected limit = 300_000

  constructor(purpose: string, stage: string, options: readonly string[]) {
    this.name = uniqueName(purpose)
    this.directory = sandbox(purpose)
    this.tree = join(this.directory, "root")
    this.image = `portfolio-${purpose}:${process.pid}`
    this.stage = stage
    this.options = options
  }

  protected build(): void {
    docker(["build", "--quiet", "--target", this.stage, "--tag", this.image, SYSTEMD_FIXTURE], {
      timeout: 600_000,
    })
  }

  // The command of the container that takes a script on its standard input.
  protected shell(): readonly string[] {
    return ["sh", "-eu"]
  }

  async start(): Promise<void> {
    this.build()
    docker([
      ...["run", "--detach", "--name", this.name, "--network", "none", "--cgroupns", "private"],
      ...this.options,
      ...["--tmpfs", "/run", "--tmpfs", "/tmp", "--env", "container=docker"],
      ...["--entrypoint", "sh", this.image, "-c"],
      // Docker mounts the private cgroup tree read-only, and systemd manages its services there.
      "umount /sys/fs/cgroup && mount -t cgroup2 cgroup2 /sys/fs/cgroup && exec /lib/systemd/systemd",
    ])
    await this.booted()
  }

  async booted(): Promise<void> {
    await waitFor(
      () =>
        /running|degraded/.test(this.run("systemctl is-system-running", true).stdout) || undefined,
      180_000,
      "systemd"
    )
  }

  run(
    script: string,
    allowFailure = false
  ): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(
      "docker",
      ["--context", dockerContext(), "exec", "--interactive", this.name, ...this.shell()],
      {
        ...{ encoding: "utf8", env: cleanEnv(), input: script, timeout: this.limit },
        maxBuffer: 64 * 1024 * 1024,
      }
    )
    // Without a status, something here ended the command, and its answer may be only a part.
    if (result.error) throw result.error
    if (!allowFailure && result.status !== 0) {
      const journal = this.run("journalctl --no-pager --lines 40", true).stdout
      throw new Error(`${script}\n${result.stdout}\n${result.stderr}\n${journal}`)
    }
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
  }

  write(path: string, text: string, mode = 0o644): void {
    mkdirSync(join(this.tree, path, ".."), { recursive: true })
    writeFileSync(join(this.tree, path), text, { mode })
  }

  copyTree(): void {
    docker(["cp", `${this.tree}/.`, `${this.name}:/`])
  }

  // Waits for the jobs that a command left queued, such as the ones of Wants.
  async settle(): Promise<void> {
    await waitFor(
      () => this.run("systemctl list-jobs --no-legend").stdout === "" || undefined,
      60_000,
      "the systemd jobs"
    )
  }

  remove(): void {
    docker(["rm", "--force", "--volumes", this.name], { allowFailure: true })
    docker(["rmi", "--force", this.image], { allowFailure: true })
    removeDirectory(this.directory)
  }
}
