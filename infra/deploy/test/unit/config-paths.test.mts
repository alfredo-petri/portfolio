import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { parseConfig, readConfig } from "../../config.mts"

const CLI = join(import.meta.dirname, "../../cli.mts")
const FOREIGN_OWNER = join(import.meta.dirname, "../helpers/foreign-owner.mts")

// Some machines let the group write by default, and then no directory made here would be trusted.
process.umask(0o022)

// Builds entries under a private directory. Each one returns the path that it created.
const workspace = (t: TestContext, parent = tmpdir()) => {
  const root = realpathSync(mkdtempSync(join(parent, "portfolio-paths-")))
  const closed: string[] = []
  t.after(() => {
    for (const path of closed) chmodSync(path, 0o700)
    rmSync(root, { recursive: true, force: true })
  })
  const foreign: string[] = []
  const directory = (name: string, mode = 0o755): string => {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    chmodSync(path, mode)
    return path
  }
  const file = (name: string, mode = 0o600, content = ""): string => {
    const path = join(root, name)
    writeFileSync(path, content)
    chmodSync(path, mode)
    return path
  }
  return {
    root,
    foreign,
    directory,
    file,
    link: (target: string, name: string): string => {
      symlinkSync(target, join(root, name))
      return join(root, name)
    },
    // From now on this path belongs to another user.
    alien: (path: string): string => {
      foreign.push(path)
      return path
    },
    // Nobody can look inside it, not even its owner.
    close: (path: string): string => {
      chmodSync(path, 0)
      closed.push(path)
      return path
    },
  }
}
type Workspace = ReturnType<typeof workspace>

type Change = {
  readonly stateDirectory?: string
  readonly compose?: Readonly<Record<string, string>>
  readonly nginx?: Readonly<Record<string, string | readonly string[] | undefined>>
}

const configure = (w: Workspace, change: Change, name = "deploy.json"): string =>
  w.file(
    name,
    0o600,
    JSON.stringify({
      dockerContext: "default",
      environmentId: "test",
      stateDirectory: change.stateDirectory ?? w.directory("own/state", 0o700),
      compose: {
        file: w.file("compose.yml"),
        envFile: w.file("portfolio.env"),
        signozEnvFile: w.file("signoz.env"),
        projectDirectory: w.root,
        ...change.compose,
      },
      nginx: {
        configPath: join(w.root, "nginx.conf"),
        pidFile: join(w.root, "nginx.pid"),
        portfolioDir: w.directory("own/portfolio"),
        stagedDirs: [],
        ...change.nginx,
      },
    })
  )

const snapshot = (path: string): readonly string[] => {
  const { ino, mode, mtimeMs, ctimeMs } = lstatSync(path)
  const own = [path, ino, mode, mtimeMs, ctimeMs].join(" ")
  try {
    return [own, ...readdirSync(path).flatMap((entry) => snapshot(join(path, entry)))]
  } catch {
    return [own]
  }
}

// The whole program, without any other one in PATH: what it does not refuse cannot reach Docker.
const run = (w: Workspace, config: string, command = "status") =>
  spawnSync(process.execPath, ["--import", FOREIGN_OWNER, CLI, "--config", config, command], {
    encoding: "utf8",
    env: { PATH: join(w.root, "programs"), FOREIGN_PATHS: JSON.stringify(w.foreign) },
  })

const assertRefused = (w: Workspace, config: string, reason: RegExp, command?: string): string => {
  const before = snapshot(w.root)
  const { status: code, stdout, stderr } = run(w, config, command)
  const out = JSON.parse(stdout || "{}") as { outcome?: string; error?: { message?: string } }
  assert.deepEqual([code, out.outcome], [2, "usage"], `${stdout}${stderr}`)
  assert.match(out.error?.message ?? "", reason)
  assert.deepEqual(snapshot(w.root), before)
  return out.error?.message ?? ""
}

const OTHER_USER = /belongs to another user/
const SHARED = /is writable by group or others/
const BROKEN = /broken link/
const LOOP = /too many links/

type Refusal = readonly [name: string, reason: RegExp, state: (w: Workspace) => string]

const REFUSED_STATE: readonly Refusal[] = [
  [
    "an ancestor of another user with mode 0755",
    OTHER_USER,
    (w) => {
      const state = w.directory("a/state", 0o700)
      w.alien(join(w.root, "a"))
      return state
    },
  ],
  [
    "a sticky ancestor of another user with mode 1777",
    OTHER_USER,
    (w) => {
      const state = w.directory("a/state", 0o700)
      w.alien(w.directory("a", 0o1777))
      return state
    },
  ],
  [
    "a distant ancestor of another user",
    OTHER_USER,
    (w) => {
      const state = w.directory("a/b/c/state", 0o700)
      w.alien(join(w.root, "a"))
      return state
    },
  ],
  [
    "an ancestor of another user inside our sticky directory",
    OTHER_USER,
    (w) => {
      const state = w.directory("a/b/state", 0o700)
      w.directory("a", 0o1777)
      w.alien(join(w.root, "a/b"))
      return state
    },
  ],
  [
    "an ancestor writable by everybody without the sticky bit",
    SHARED,
    (w) => {
      const state = w.directory("a/state", 0o700)
      w.directory("a", 0o777)
      return state
    },
  ],
  [
    "an ancestor writable by others but not by its group",
    SHARED,
    (w) => {
      const state = w.directory("a/state", 0o700)
      w.directory("a", 0o757)
      return state
    },
  ],
  [
    "an ancestor writable by its group",
    SHARED,
    (w) => {
      const state = w.directory("a/state", 0o700)
      w.directory("a", 0o775)
      return state
    },
  ],
  ["a directory of another user", OTHER_USER, (w) => w.alien(w.directory("a", 0o700))],
  ["a directory of root", /must belong to the user running the CLI/, () => "/usr"],
  ["a directory writable by its group", /must not be writable/, (w) => w.directory("a", 0o770)],
  ["a sticky directory open to everybody", /must not be writable/, (w) => w.directory("a", 0o1777)],
  [
    "a missing directory that anybody could create first",
    /could be created by another user/,
    (w) => join(w.directory("a", 0o1777), "state"),
  ],
  [
    "a missing directory under an ancestor of another user",
    OTHER_USER,
    (w) => join(w.alien(w.directory("a")), "state"),
  ],
  [
    "a link inside a directory of another user to a trusted one",
    OTHER_USER,
    (w) => {
      w.directory("real/state", 0o700)
      w.alien(w.directory("a"))
      return join(w.link(join(w.root, "real"), "a/current"), "state")
    },
  ],
  [
    "a link of another user inside our sticky directory",
    OTHER_USER,
    (w) => {
      w.directory("real/state", 0o700)
      w.directory("a", 0o1777)
      return join(w.alien(w.link(join(w.root, "real"), "a/current")), "state")
    },
  ],
  [
    "a link inside a directory writable by others",
    SHARED,
    (w) => {
      w.directory("real/state", 0o700)
      w.directory("a", 0o777)
      return join(w.link(join(w.root, "real"), "a/current"), "state")
    },
  ],
  [
    "a trusted link through a second one inside a directory of another user",
    OTHER_USER,
    (w) => {
      w.directory("real/state", 0o700)
      w.alien(w.directory("a"))
      w.link(join(w.root, "real"), "a/second")
      return join(w.link(join(w.root, "a/second"), "first"), "state")
    },
  ],
  [
    "a link whose target leaves a directory of another user with ..",
    OTHER_USER,
    (w) => {
      w.directory("real/state", 0o700)
      w.alien(w.directory("a"))
      return join(w.link("a/../real", "current"), "state")
    },
  ],
  [
    "a link to a directory of another user",
    OTHER_USER,
    (w) => {
      w.directory("a/state", 0o700)
      return join(w.link(w.alien(join(w.root, "a")), "current"), "state")
    },
  ],
  [
    "a link in the place of the directory itself",
    /must be a directory/,
    (w) => w.link(w.directory("real", 0o700), "state"),
  ],
  [
    "a path with .., which means another place after a link",
    /must not contain \.\./,
    (w) => `${w.directory("a")}/../own/state`,
  ],
  ["a broken link on the way", BROKEN, (w) => join(w.link(join(w.root, "gone"), "a"), "state")],
  ["a broken link at the end", BROKEN, (w) => w.link("gone/state", "a")],
  ["a loop on the way", LOOP, (w) => join(w.link("a", "a"), "state")],
  [
    "a loop of two links at the end",
    LOOP,
    (w) => {
      w.link("b", "a")
      return w.link("a", "b")
    },
  ],
  ["a file on the way", /must be a directory/, (w) => join(w.file("a"), "state")],
  ["a file at the end", /must be a directory/, (w) => w.file("a")],
  ["an ancestor that cannot be read", /EACCES/, (w) => join(w.close(w.directory("a")), "state")],
  ["a name that is too long", /ENAMETOOLONG/, (w) => join(w.root, "a".repeat(300), "state")],
]

describe("the state directory that the CLI trusts", () => {
  for (const [name, reason, state] of REFUSED_STATE) {
    it(`refuses ${name} with exit 2, without touching anything`, (t) => {
      const w = workspace(t)
      const stateDirectory = state(w)
      assertRefused(w, configure(w, { stateDirectory }), reason)
    })
  }

  for (const [name, state] of [
    ["one that exists", (w) => w.directory("a/state", 0o700)],
    [
      "one inside our sticky directory",
      (w) => {
        const state = w.directory("a/state", 0o700)
        w.directory("a", 0o1777)
        return state
      },
    ],
    ["a missing one", (w) => join(w.directory("a"), "b/state")],
    [
      "one behind trusted links, absolute and relative",
      (w) => {
        w.directory("real/state", 0o700)
        w.link(join(w.root, "real"), "second")
        w.directory("a")
        return join(w.link("../second", "a/current"), "state")
      },
    ],
    [
      "a missing one behind a trusted link",
      (w) => join(w.link(w.directory("real"), "current"), "state"),
    ],
  ] satisfies readonly (readonly [string, (w: Workspace) => string])[]) {
    it(`accepts ${name}, and keeps the path as it was written`, (t) => {
      const w = workspace(t)
      const stateDirectory = state(w)
      assert.equal(readConfig(configure(w, { stateDirectory })).stateDirectory, stateDirectory)
    })
  }

  it("accepts one under the /tmp of root, which is sticky", (t) => {
    const { uid, mode } = lstatSync("/tmp")
    assert.deepEqual([uid, mode & 0o7777], [0, 0o1777])
    const w = workspace(t, "/tmp")
    const stateDirectory = w.directory("state", 0o700)
    assert.equal(readConfig(configure(w, { stateDirectory })).stateDirectory, stateDirectory)
  })
})

describe("the other paths of the configuration", () => {
  const foreignDirectory = (w: Workspace): string => w.alien(w.directory("a"))
  for (const [name, reason, change] of [
    [
      "nginx.portfolioDir under an ancestor of another user",
      OTHER_USER,
      (w) => {
        const portfolioDir = w.directory("a/portfolio")
        w.alien(join(w.root, "a"))
        return { nginx: { portfolioDir } }
      },
    ],
    [
      "nginx.portfolioDir that does not exist",
      /must be an existing directory/,
      (w) => ({ nginx: { portfolioDir: join(w.root, "gone") } }),
    ],
    ["nginx.portfolioDir in a loop", LOOP, (w) => ({ nginx: { portfolioDir: w.link("a", "a") } })],
    // Whoever replaces one of these decides what runs, in the containers or as the CLI user.
    ...(
      [
        ["compose.file", (file) => ({ compose: { file } })],
        ["compose.envFile", (envFile) => ({ compose: { envFile } })],
        ["compose.signozEnvFile", (signozEnvFile) => ({ compose: { signozEnvFile } })],
        ["nginx.binary", (binary) => ({ nginx: { binary } })],
        ["nginx.command", (program) => ({ nginx: { command: [program, "exec"] } })],
        ["nginx.configPath", (configPath) => ({ nginx: { configPath } })],
        ["nginx.configFile", (configFile) => ({ nginx: { configFile } })],
      ] satisfies readonly (readonly [string, (path: string) => Change])[]
    ).flatMap(([field, change]): (readonly [string, RegExp, (w: Workspace) => Change])[] => [
      [
        `${field} inside a directory of another user`,
        OTHER_USER,
        (w) => {
          foreignDirectory(w)
          return change(w.file("a/x", 0o755))
        },
      ],
      [
        `${field} inside a directory writable by its group`,
        SHARED,
        (w) => {
          w.directory("a", 0o775)
          return change(w.file("a/x", 0o755))
        },
      ],
      [
        `${field} through a link inside a directory of another user`,
        OTHER_USER,
        (w) => {
          foreignDirectory(w)
          return change(w.link(w.file("x", 0o755), "a/x"))
        },
      ],
      [`${field} of another user`, OTHER_USER, (w) => change(w.alien(w.file("x", 0o755)))],
      [`${field} writable by its group`, /must not be writable/, (w) => change(w.file("x", 0o775))],
      [`${field} writable by others`, /must not be writable/, (w) => change(w.file("x", 0o757))],
      [`${field} that is a directory`, /must be a file/, (w) => change(w.directory("x"))],
      [`${field} below a file`, /must be a directory/, (w) => change(join(w.file("x"), "y"))],
      [`${field} in a loop`, LOOP, (w) => change(w.link("x", "x"))],
      [
        `${field} that cannot be reached`,
        /EACCES/,
        (w) => change(join(w.close(w.directory("x")), "y")),
      ],
    ]),
    [
      "nginx.configPath that the CLI reads although the commands run elsewhere",
      SHARED,
      (w) => {
        w.directory("a", 0o775)
        return { nginx: { command: ["docker"], configPath: w.file("a/x", 0o644) } }
      },
    ],
    [
      "nginx.configPath that nginx -t reads although the CLI reads another file",
      SHARED,
      (w) => {
        w.directory("a", 0o775)
        const configPath = w.file("a/x", 0o644)
        return { nginx: { configPath, configFile: w.file("nginx.conf", 0o644) } }
      },
    ],
    ["nginx.pidFile in a loop", /ELOOP/, (w) => ({ nginx: { pidFile: w.link("x", "x") } })],
    [
      "nginx.pidFile below a file",
      /ENOTDIR/,
      (w) => ({ nginx: { pidFile: join(w.file("x"), "y") } }),
    ],
    [
      "nginx.pidFile that cannot be reached",
      /EACCES/,
      (w) => ({ nginx: { pidFile: join(w.close(w.directory("x")), "y") } }),
    ],
    [
      "nginx.stagedDirs that the operator named and does not exist",
      /nginx\.stagedDirs must be an existing directory: .*\/gone$/,
      (w) => ({ nginx: { stagedDirs: [w.directory("sites"), join(w.root, "gone")] } }),
    ],
    [
      "nginx.stagedDirs below a file",
      /ENOTDIR/,
      (w) => ({ nginx: { stagedDirs: [join(w.file("x"), "y")] } }),
    ],
    [
      "nginx.stagedDirs that cannot be reached",
      /EACCES/,
      (w) => ({ nginx: { stagedDirs: [join(w.close(w.directory("x")), "y")] } }),
    ],
    [
      "compose.projectDirectory below a file",
      /ENOTDIR/,
      (w) => ({ compose: { projectDirectory: join(w.file("x"), "y") } }),
    ],
    [
      "compose.projectDirectory that cannot be reached",
      /EACCES/,
      (w) => ({ compose: { projectDirectory: join(w.close(w.directory("x")), "y") } }),
    ],
  ] satisfies readonly (readonly [string, RegExp, (w: Workspace) => Change])[]) {
    it(`refuses ${name} with exit 2, without touching anything`, (t) => {
      const w = workspace(t)
      assertRefused(w, configure(w, change(w)), reason)
    })
  }

  it("leaves out a default directory of nginx.stagedDirs that this Nginx does not have", (t) => {
    const w = workspace(t)
    const config = configure(w, { nginx: { stagedDirs: undefined } })
    const lstat = fs.lstatSync
    t.after(() => {
      fs.lstatSync = lstat
      syncBuiltinESMExports()
    })
    const present = "/etc/nginx/sites-enabled"
    fs.lstatSync = ((path: string, options?: fs.StatSyncOptions) => {
      if (path === present) return lstat(w.root, options)
      if (path !== "/etc/nginx/sites-available") return lstat(path, options)
      throw Object.assign(new Error("absent"), { code: "ENOENT" })
    }) as typeof fs.lstatSync
    syncBuiltinESMExports()
    assert.deepEqual(readConfig(config).nginx.stagedDirs, [present])
    // The same path is refused when the operator wrote it.
    const named = configure(w, { nginx: { stagedDirs: ["/etc/nginx/sites-available"] } })
    assert.throws(() => readConfig(named), /must be an existing directory/)
  })

  it("accepts files that do not exist yet", (t) => {
    const w = workspace(t)
    const gone = join(w.root, "gone")
    const config = configure(w, {
      compose: { file: gone, envFile: gone, signozEnvFile: gone, projectDirectory: gone },
      nginx: { configPath: gone, configFile: gone, pidFile: gone, binary: gone },
    })
    assert.equal(readConfig(config).compose.file, gone)
  })
})

describe("the main configuration of Nginx", () => {
  it("accepts the one of production", (t) => {
    const w = workspace(t)
    const configPath = "/etc/nginx/nginx.conf"
    assert.equal(readConfig(configure(w, { nginx: { configPath } })).nginx.configPath, configPath)
  })

  it("does not look here for a path that only an Nginx elsewhere sees", (t) => {
    const w = workspace(t)
    w.directory("a", 0o777)
    for (const configPath of [w.file("a/x"), w.link("x", "x"), w.directory("b")]) {
      const nginx = { command: ["docker"], configPath, configFile: w.file("nginx.conf", 0o644) }
      assert.equal(readConfig(configure(w, { nginx })).nginx.configPath, configPath)
    }
  })
})

describe("the files of the repository, installed as the guide says", () => {
  const INFRA = join(import.meta.dirname, "../../..")

  it("are accepted when copied without their mode, and refused with the one of a shared checkout", (t) => {
    const w = workspace(t)
    const copy = (...args: readonly string[]) => {
      const { status, stderr } = spawnSync("cp", args, { encoding: "utf8" })
      assert.equal(status, 0, stderr)
    }
    // What a checkout with umask 002 looks like.
    const checkout = join(w.root, "checkout")
    copy("-r", join(INFRA, "nginx"), checkout)
    copy(join(INFRA, "compose/compose.production.yml"), checkout)
    assert.equal(spawnSync("chmod", ["-R", "g+w", checkout]).status, 0)

    const portfolioDir = join(w.root, "portfolio")
    copy("-r", checkout, portfolioDir)
    const file = join(portfolioDir, "compose.production.yml")
    const stateDirectory = join(w.directory("lib"), "deploy/state")
    const installed = { stateDirectory, compose: { file }, nginx: { portfolioDir } }
    assert.equal(readConfig(configure(w, installed)).stateDirectory, stateDirectory)

    const preserved = join(w.root, "preserved")
    copy("-a", checkout, preserved)
    const config = configure(w, { ...installed, nginx: { portfolioDir: preserved } })
    assertRefused(w, config, /nginx\.portfolioDir must not be writable .* has mode 0775/)
  })

  it("puts the state under directories of root that nobody else writes", () => {
    const rules = readFileSync(join(INFRA, "tmpfiles.d/portfolio.conf"), "utf8").matchAll(
      /^d (\S+) (\d+) (\S+) (\S+) /gm
    )
    const { stateDirectory } = parseConfig('{"dockerContext":"default","environmentId":"x"}')
    const above = [...rules].filter(([, path]) => `${stateDirectory}/`.startsWith(`${path}/`))
    assert.deepEqual(
      above.map(([, path, mode, owner]) => [path, mode, owner]),
      [["/var/lib/portfolio", "0755", "root"]]
    )
  })
})

describe("the programs that the CLI runs for Nginx", () => {
  it("never runs one that another user can replace, and runs the same one when nobody can", (t) => {
    const w = workspace(t)
    const flock = (process.env.PATH ?? "")
      .split(delimiter)
      .map((entry) => join(entry, "flock"))
      .find((path) => existsSync(path))
    assert.ok(flock)
    w.directory("programs")
    w.link(flock, "programs/flock")
    w.directory("a")
    const ran = join(w.root, "ran")
    const program = w.file("a/run", 0o755, `#!/bin/sh\n: > "${ran}"\nexit 1\n`)
    const config = configure(w, { nginx: { command: [program] } })
    chmodSync(program, 0o775)
    assertRefused(w, config, /must not be writable/)
    assert.equal(existsSync(ran), false)
    chmodSync(program, 0o755)
    assert.notEqual(run(w, config).status, 2)
    assert.equal(existsSync(ran), true)
  })

  it("accepts the ones of the system through the links of root, and names found in PATH", (t) => {
    const w = workspace(t)
    assert.notEqual(realpathSync("/bin/sh"), "/bin/sh")
    for (const nginx of [
      { binary: "/usr/sbin/nginx" },
      { binary: "/bin/sh", command: ["/bin/sh", "-c", "a/b"] },
      { command: ["/usr/bin/env", "../nginx"] },
      { binary: "nginx", command: ["docker", "exec", "nginx"] },
    ]) {
      assert.ok(readConfig(configure(w, { nginx })), JSON.stringify(nginx))
    }
  })

  it("refuses a relative path, which would depend on the current directory", (t) => {
    for (const program of ["a/run", "./run", "../run", "."]) {
      for (const nginx of [{ binary: program }, { command: [program] }]) {
        const w = workspace(t)
        assertRefused(w, configure(w, { nginx }), /must be an absolute path/)
      }
    }
  })
})

// A refusal also stops status and recover, so in an emergency the message must be enough to act on.
describe("the message of a refusal", () => {
  for (const command of ["status", "recover"]) {
    for (const [name, message, change] of [
      [
        "a program behind a link, by its real path and mode",
        "nginx.binary must not be writable by group or others: ROOT/real has mode 0775",
        (w) => {
          w.file("real", 0o775)
          return { nginx: { binary: w.link("real", "nginx") } }
        },
      ],
      [
        "a directory on the way and its mode",
        "nginx.command cannot be trusted: ROOT/a is writable by group or others without the sticky bit (mode 0775)",
        (w) => {
          w.directory("a", 0o775)
          return { nginx: { command: [w.file("a/run", 0o755)] } }
        },
      ],
      [
        "a directory of another user and who owns it",
        "compose.file cannot be trusted: ROOT/a belongs to another user (uid 4242)",
        (w) => {
          w.alien(w.directory("a"))
          return { compose: { file: w.file("a/compose.yml") } }
        },
      ],
      [
        "the state directory and its mode",
        "stateDirectory must not be writable by group or others: ROOT/state has mode 0770",
        (w) => ({ stateDirectory: w.directory("state", 0o770) }),
      ],
      [
        "the main configuration of Nginx and its mode",
        "nginx.configPath must not be writable by group or others: ROOT/x has mode 0664",
        (w) => ({ nginx: { configPath: w.file("x", 0o664) } }),
      ],
      [
        "what cannot be read",
        "compose.envFile cannot be examined: ROOT/a/env: EACCES",
        (w) => ({ compose: { envFile: join(w.close(w.directory("a")), "env") } }),
      ],
    ] satisfies readonly (readonly [string, string, (w: Workspace) => Change])[]) {
      it(`names, for ${command}, ${name}`, (t) => {
        const w = workspace(t)
        const config = configure(w, change(w))
        assert.equal(assertRefused(w, config, /./, command), message.replace("ROOT", w.root))
      })
    }
  }
})

// It names the program that runs the Nginx commands, so whoever replaces it runs anything as us.
describe("the configuration file itself", () => {
  for (const [name, reason, config] of [
    [
      "inside a directory of another user",
      OTHER_USER,
      (w) => {
        w.alien(w.directory("a"))
        return configure(w, {}, "a/deploy.json")
      },
    ],
    ["of another user", OTHER_USER, (w) => w.alien(configure(w, {}))],
    [
      "writable by its group",
      /must not be writable/,
      (w) => {
        const path = configure(w, {})
        chmodSync(path, 0o660)
        return path
      },
    ],
    ["behind a broken link", BROKEN, (w) => w.link("gone", "deploy.json")],
    ["in a loop", LOOP, (w) => w.link("deploy.json", "deploy.json")],
    ["that is a directory", /must be a file/, (w) => w.directory("deploy.json")],
    ["that does not exist", /ENOENT/, (w) => join(w.root, "deploy.json")],
  ] satisfies readonly (readonly [string, RegExp, (w: Workspace) => string])[]) {
    it(`is refused ${name} with exit 2, without touching anything`, (t) => {
      const w = workspace(t)
      assertRefused(w, config(w), reason)
    })
  }

  it("is accepted through a trusted link", (t) => {
    const w = workspace(t)
    const link = w.link(configure(w, {}), "current.json")
    assert.equal(readConfig(link).environmentId, "test")
  })
})
