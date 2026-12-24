import { spawn } from "node:child_process"
import { createWriteStream, rmSync } from "node:fs"

const TOOL_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LD_LIBRARY_PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_RUNTIME_DIR",
  "DOCKER_CONFIG",
  "PGPASSWORD",
  "PGSSLMODE",
  "PORTFOLIO_DOCKER_CONTEXT",
  "PORTFOLIO_BACKUP_POSTGRES_IMAGE",
] as const

// External PostgreSQL tools receive only what they need, never application secrets or connection
// URLs from the job environment.
const toolEnvironment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const key of TOOL_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return { ...env, ...extra }
}

export type PgDumpInvocation = {
  args: string[]
  env: Record<string, string>
}

const parseConnection = (connectionString: string) => {
  let url: URL
  try {
    url = new URL(connectionString)
  } catch {
    throw new Error("connection string is invalid")
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("connection string must use postgres")
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""))
  if (!database) throw new Error("connection string must include a database name")
  const username = decodeURIComponent(url.username)
  if (!username) throw new Error("connection string must include a user")
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (!host) throw new Error("connection string must include a host")
  const port = url.port || "5432"
  const password = decodeURIComponent(url.password)
  const sslmode = url.searchParams.get("sslmode")
  return { host, port, database, username, password, sslmode }
}

// The password never enters argv: pg_dump receives it through PGPASSWORD, and the remaining
// connection parameters are passed without the URL (Spec 004, 8.1).
export const pgDumpInvocation = ({
  connectionString,
  snapshotId,
}: {
  connectionString: string
  snapshotId: string
  outputPath: string
}): PgDumpInvocation => {
  if (!snapshotId) throw new Error("snapshot identifier is required")
  const { host, port, database, username, password, sslmode } = parseConnection(connectionString)
  const env: Record<string, string> = { PGPASSWORD: password }
  if (sslmode) env.PGSSLMODE = sslmode
  return {
    args: [
      "-Fc",
      "--snapshot",
      snapshotId,
      "--exclude-table-data=app.contact_rate_limit",
      "--host",
      host,
      "--port",
      port,
      "--username",
      username,
      "--dbname",
      database,
      "--no-password",
    ],
    env,
  }
}

const runSimple = async (
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  errorMessage: string,
  signal?: AbortSignal
): Promise<void> => {
  if (signal?.aborted) throw new Error(errorMessage)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let childClosed = false
    let exitCode: number | null = null
    let failure: Error | null = null
    let terminating = false
    let forceTimer: NodeJS.Timeout | undefined
    const stopTimer = () => {
      if (forceTimer) clearTimeout(forceTimer)
      forceTimer = undefined
    }
    const settle = () => {
      if (settled) return
      if (failure) {
        if (!childClosed) return
        settled = true
        stopTimer()
        signal?.removeEventListener("abort", onAbort)
        reject(failure)
        return
      }
      if (!childClosed) return
      settled = true
      stopTimer()
      signal?.removeEventListener("abort", onAbort)
      if (exitCode === 0) resolve()
      else reject(new Error(errorMessage))
    }
    const child = spawn(binary, args, {
      env,
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    })
    const killGroup = (killSignal: NodeJS.Signals) => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, killSignal)
      } catch {
        try {
          child.kill(killSignal)
        } catch {
          // The process already ended.
        }
      }
    }
    const terminate = (error: Error) => {
      if (settled) return
      if (!failure) failure = error
      if (!terminating && !childClosed) {
        terminating = true
        killGroup("SIGTERM")
        forceTimer = setTimeout(() => {
          killGroup("SIGKILL")
          forceTimer = undefined
        }, 1_000)
      }
      settle()
    }
    const onAbort = () => terminate(new Error(errorMessage))
    child.on("error", () => {
      childClosed = true
      exitCode = -1
      terminate(new Error(errorMessage))
    })
    child.on("close", (code) => {
      childClosed = true
      exitCode = code
      settle()
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export const pgRestoreInvocation = ({
  connectionString,
}: {
  connectionString: string
}): PgDumpInvocation => {
  const { host, port, database, username, password, sslmode } = parseConnection(connectionString)
  const env: Record<string, string> = { PGPASSWORD: password }
  if (sslmode) env.PGSSLMODE = sslmode
  return {
    args: [
      "--no-owner",
      "--no-acl",
      "--exit-on-error",
      "--host",
      host,
      "--port",
      port,
      "--username",
      username,
      "--dbname",
      database,
      "--no-password",
    ],
    env,
  }
}

export const verifyDump = async ({
  path,
  binary = "pg_restore",
  signal,
}: {
  path: string
  binary?: string
  signal?: AbortSignal
}): Promise<void> => {
  await runSimple(binary, ["--list", path], toolEnvironment(), "dump verification failed", signal)
}

export const runPgRestore = async ({
  connectionString,
  inputPath,
  binary = "pg_restore",
  signal,
}: {
  connectionString: string
  inputPath: string
  binary?: string
  signal?: AbortSignal
}): Promise<void> => {
  if (signal?.aborted) throw new Error("pg_restore aborted")
  const invocation = pgRestoreInvocation({ connectionString })
  const env = toolEnvironment(invocation.env)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let childClosed = false
    let exitCode: number | null = null
    let failure: Error | null = null
    let terminating = false
    let forceTimer: NodeJS.Timeout | undefined
    const stopTimer = () => {
      if (forceTimer) clearTimeout(forceTimer)
      forceTimer = undefined
    }
    const settle = () => {
      if (settled) return
      if (failure) {
        if (!childClosed) return
        settled = true
        stopTimer()
        signal?.removeEventListener("abort", onAbort)
        reject(failure)
        return
      }
      if (!childClosed) return
      settled = true
      stopTimer()
      signal?.removeEventListener("abort", onAbort)
      if (exitCode === 0) resolve()
      else reject(new Error("pg_restore failed"))
    }
    const child = spawn(binary, [...invocation.args, inputPath], {
      env,
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    })
    const killGroup = (killSignal: NodeJS.Signals) => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, killSignal)
      } catch {
        try {
          child.kill(killSignal)
        } catch {
          // already gone
        }
      }
    }
    const terminate = (error: Error) => {
      if (settled) return
      if (!failure) failure = error
      if (!terminating && !childClosed) {
        terminating = true
        killGroup("SIGTERM")
        forceTimer = setTimeout(() => killGroup("SIGKILL"), 1_000)
      }
      settle()
    }
    const onAbort = () => terminate(new Error("pg_restore aborted"))
    child.on("error", () => {
      childClosed = true
      exitCode = -1
      terminate(new Error("pg_restore failed"))
    })
    child.on("close", (code) => {
      childClosed = true
      exitCode = code
      settle()
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export const runPgDump = async ({
  connectionString,
  snapshotId,
  outputPath,
  binary = "pg_dump",
  signal,
}: {
  connectionString: string
  snapshotId: string
  outputPath: string
  binary?: string
  signal?: AbortSignal
}): Promise<void> => {
  if (signal?.aborted) throw new Error("pg_dump aborted")
  const invocation = pgDumpInvocation({ connectionString, snapshotId, outputPath })
  const env = toolEnvironment(invocation.env)
  const output = createWriteStream(outputPath, { flags: "wx", mode: 0o600 })
  const cleanupPartial = () => {
    try {
      rmSync(outputPath, { force: true })
    } catch {
      // The temp workspace removal handles what is left.
    }
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let childClosed = false
    let streamFinished = false
    let exitCode: number | null = null
    let failure: Error | null = null
    let terminating = false
    let forceTimer: NodeJS.Timeout | undefined

    const stopTimer = () => {
      if (forceTimer) clearTimeout(forceTimer)
      forceTimer = undefined
    }
    const settle = () => {
      if (settled) return
      if (failure) {
        if (!childClosed) return
        settled = true
        stopTimer()
        signal?.removeEventListener("abort", onAbort)
        if (!output.destroyed) output.destroy()
        cleanupPartial()
        reject(failure)
        return
      }
      if (!childClosed || !streamFinished) return
      if (exitCode === 0) {
        settled = true
        stopTimer()
        signal?.removeEventListener("abort", onAbort)
        resolve()
      } else {
        settled = true
        stopTimer()
        signal?.removeEventListener("abort", onAbort)
        if (!output.destroyed) output.destroy()
        cleanupPartial()
        reject(new Error("pg_dump failed"))
      }
    }

    const child = spawn(binary, invocation.args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    const killGroup = (killSignal: NodeJS.Signals) => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, killSignal)
      } catch {
        try {
          child.kill(killSignal)
        } catch {
          // The process already ended.
        }
      }
    }
    const terminate = (error: Error) => {
      if (settled) return
      if (!failure) failure = error
      if (!output.destroyed) output.destroy()
      if (!terminating && !childClosed) {
        terminating = true
        killGroup("SIGTERM")
        forceTimer = setTimeout(() => killGroup("SIGKILL"), 1_000)
      }
      settle()
    }
    const onAbort = () => terminate(new Error("pg_dump aborted"))
    child.stderr.resume()
    child.stdout.pipe(output)
    child.on("error", () => {
      childClosed = true
      exitCode = -1
      terminate(new Error("pg_dump failed"))
    })
    child.on("close", (code) => {
      childClosed = true
      exitCode = code
      settle()
    })
    output.on("error", () => terminate(new Error("pg_dump failed")))
    output.on("finish", () => {
      streamFinished = true
      settle()
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}
