import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

import { tmpfilesSourceErrors } from "../../validate.mts"

const SOURCE = resolve(import.meta.dirname, "../../portfolio.conf")
const ALERTING = resolve(import.meta.dirname, "../../../alerting")

type AclEntry = { tag: number; perm: number; id: number }
const TAGS = { USER_OBJ: 1, USER: 2, GROUP_OBJ: 4, GROUP: 8, MASK: 16, OTHER: 32 }

// Decodes system.posix_acl_access / system.posix_acl_default (POSIX ACL xattr format).
const decodeAcl = (bytes: Buffer): AclEntry[] => {
  const entries: AclEntry[] = []
  for (let offset = 4; offset < bytes.length; offset += 8) {
    entries.push({
      tag: bytes.readUInt16LE(offset),
      perm: bytes.readUInt16LE(offset + 2),
      id: bytes.readUInt32LE(offset + 4),
    })
  }
  return entries
}

const readAcl = (path: string, name: string): Buffer | undefined => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `import os,sys\ntry:\n print(os.getxattr(sys.argv[1], sys.argv[2]).hex())\nexcept OSError as error:\n print("" if error.errno == 61 else "ERROR", file=sys.stderr)\n sys.exit(0 if error.errno == 61 else 1)`,
      path,
      name,
    ],
    { encoding: "utf8" }
  )
  if (result.status !== 0) throw new Error(result.stderr)
  const text = result.stdout.trim()
  return text ? Buffer.from(text, "hex") : undefined
}

const must = <T,>(value: T | undefined, message = "missing item"): T => {
  if (value === undefined) throw new Error(message)
  return value
}

const permissions = (entry: AclEntry): string =>
  ["r", "w", "x"].map((char, index) => (entry.perm & (4 >> index) ? char : "-")).join("")

describe("systemd-tmpfiles.d portfolio directories and ACLs (T02/T07/T44)", () => {
  const source = readFileSync(SOURCE, "utf8")

  it("declares every required directory and fails when the backups/erasures mutation removes one", () => {
    assert.deepEqual(tmpfilesSourceErrors(source), [])
    const removed = source.replace(/^d \/var\/lib\/portfolio\/backups .*\n/m, "")
    assert.ok(
      tmpfilesSourceErrors(removed).some((error) => /backups/.test(error)),
      "removing the backups directory must fail the tmpfiles contract"
    )
    const loose = source.replace(
      "d /var/lib/portfolio/erasures 0700 10005 10005 -",
      "d /var/lib/portfolio/erasures 0755 10005 10005 -"
    )
    assert.ok(tmpfilesSourceErrors(loose).some((error) => /erasures/.test(error)))
  })

  it("keeps the restorations, the isolated origins and the record of a start private", () => {
    for (const [name, loose] of [
      ["restoration", "0755 root root"],
      ["restoration", "0700 10005 10005"],
      ["origins", "0755 root root"],
      ["start-guard", "0755 root root"],
      ["start-guard", "0700 10005 10005"],
    ] as const) {
      const line = `d /var/lib/portfolio/${name} 0700 root root -`
      assert.ok(source.includes(`${line}\n`), line)
      for (const mutated of [
        source.replace(`${line}\n`, ""),
        source.replace(line, `d /var/lib/portfolio/${name} ${loose} -`),
        source.replace(line, `d /var/lib/portfolio/${name} 0700 root root 30d`),
      ]) {
        assert.ok(tmpfilesSourceErrors(mutated).some((error) => error.includes(line)))
      }
    }
  })

  it("has no line that cleans or makes again the record of a start, or what it is in", () => {
    const path = "/var/lib/portfolio/start-guard"
    for (const line of [
      ...["D", "D!", "R", "R!", "r", "e", "q", "v", "L+", "C+", "f+", "x", "z", "Z", "a+"].map(
        (type) => `${type} ${path} 0700 root root -`
      ),
      ...["d!", "d=", "d$"].map((type) => `${type} ${path} 0700 root root -`),
      `d ${path} 0700 root root 30d`,
      `d ${path} 0700 root root 0`,
      `d ${path} 0755 root root -`,
      `d ${path} 0700 10005 10005 -`,
      `  R   ${path}`,
      `R\t${path}`,
      `R ${path}/`,
      `R ${path}/attempt.json`,
      `r ${path}/*`,
      `d ${path}/work 0700 root root 1d`,
      "d /var/lib/portfolio 0777 root root -",
      "d /var/lib/portfolio 0755 10005 root -",
      "d /var/lib/portfolio 0755 root 10005 -",
      "d /var/lib/portfolio",
      "d /var/lib/portfolio/ 0775 root root -",
      "d /var/lib 0777 root root -",
      "d / 0755 www-data root -",
      "R /var/lib/portfolio",
      "D /var/lib/portfolio 0755 root root -",
      "d /var/lib/portfolio 0755 root root 10d",
      "e /var/lib - - - 10d",
      "R /var",
      "D /",
      "R /var/lib/portfolio/start-*",
      "R /var/lib/port[f]olio",
      "R /var/*/portfolio",
      "R /var//lib/./portfolio/origins/../start-guard",
      "R %S/portfolio/start-guard",
      `R "${path}"`,
      "R /var/lib/portfolio/start\\x2dguard",
    ]) {
      const errors = tmpfilesSourceErrors(`${source}${line}\n`)
      assert.equal(errors.length, 1, line)
      assert.match(errors[0] ?? "", /must not clean or change \/var\/lib\/portfolio\/start-guard/)
      assert.equal(tmpfilesSourceErrors(`${line}\n${source}`).length, 1, `${line} first`)
    }
    for (const line of [
      `# R ${path}`,
      "d /var/lib 0755 root root -",
      "d /var/lib/portfolio/start-guardian 0700 root root 1d",
      "R /var/lib/portfolio/start",
      "r /run/portfolio/*.tmp",
    ]) {
      assert.deepEqual(tmpfilesSourceErrors(`${source}${line}\n`), [], line)
    }
  })

  it("creates the directory where the evaluator reads the isolated origins, and no similar one", () => {
    const evaluator = readFileSync(resolve(ALERTING, "evaluator.py"), "utf8")
    const read = must(/"--origins", type=Path, default=Path\("([^"]+)"\)/.exec(evaluator)?.[1])
    const unit = readFileSync(resolve(ALERTING, "../systemd/portfolio-alerting.service"), "utf8")
    assert.doesNotMatch(unit, /--origins/, "the unit keeps the default")
    const created = [...source.matchAll(/^\S+ (\S*\/origins?)(?=[\s/])/gm)].map(([, path]) => path)
    assert.deepEqual(created, [read])
  })

  it("declares the root-owned parent and per-service directories with the right owners and modes", () => {
    assert.match(source, /^d \/run\/portfolio 0755 root root -$/m)
    for (const [service, uid] of [
      ["web", 10001],
      ["api", 10002],
      ["rum", 10004],
    ] as const) {
      assert.match(
        source,
        new RegExp(`^d /run/portfolio/${service} 0750 ${uid} ${uid} -$`, "m"),
        `${service} directory`
      )
      assert.match(
        source,
        new RegExp(`^a /run/portfolio/${service} - - - - .*\\bg:www-data:--x\\b.*$`, "m"),
        `${service} access ACL`
      )
      assert.match(
        source,
        new RegExp(
          `^a\\+ /run/portfolio/${service} - - - - d:u::rw-,d:g::---,d:o::---,d:g:www-data:rw-,d:m::rw-$`,
          "m"
        ),
        `${service} default ACL`
      )
    }
    assert.match(source, /^d \/run\/portfolio\/log 0750 www-data www-data -$/m)
    assert.match(source, /^d \/var\/log\/portfolio 0750 www-data www-data -$/m)
    assert.match(source, /^d \/run\/portfolio\/signoz-ui 0750 10006 10006 -$/m)
    assert.match(source, /^a \/run\/portfolio\/signoz-ui - - - - .*\bg:sudo:--x\b.*$/m)
    assert.match(
      source,
      /^a\+ \/run\/portfolio\/signoz-ui - - - - d:u::rw-,d:g::---,d:o::---,d:g:sudo:rw-,d:m::rw-$/m
    )
    assert.match(source, /^d \/var\/lib\/portfolio 0755 root root -$/m)
    for (const directory of ["backups", "erasures"]) {
      assert.match(
        source,
        new RegExp(`^d /var/lib/portfolio/${directory} 0700 10005 10005 -$`, "m")
      )
    }
  })

  it("applies the ACLs with real systemd-tmpfiles and leaves mode 0750, --x access and rw- defaults", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-tmpfiles-"))
    try {
      mkdirSync(join(directory, "etc/tmpfiles.d"), { recursive: true })
      const uid = process.getuid?.() ?? 0
      const gid = process.getgid?.() ?? 0
      // The real service UIDs are asserted above; systemd-tmpfiles can only chown to this user
      // without privileges, so the fixture substitutes the current owner but keeps the ACLs and
      // the 0750 mode intact for the real ACL engine.
      const fixture = source
        .split("\n")
        .map((line) => {
          if (!line.startsWith("d ")) return line
          const parts = line.split(/\s+/)
          parts[3] = String(uid)
          parts[4] = String(gid)
          return parts.join(" ")
        })
        .join("\n")
      writeFileSync(join(directory, "etc/tmpfiles.d/portfolio.conf"), fixture)
      const result = spawnSync("systemd-tmpfiles", [`--root=${directory}`, "--create"], {
        encoding: "utf8",
      })
      assert.equal(result.status, 0, result.stderr)

      const parent = join(directory, "run/portfolio")
      assert.equal(statMode(parent), 0o755)
      for (const name of ["backups", "erasures"]) {
        const path = join(directory, "var/lib/portfolio", name)
        assert.equal(statMode(path), 0o700, `${name} mode`)
        const owner = statOwner(path)
        assert.deepEqual(owner, [process.getuid?.() ?? 0, process.getgid?.() ?? 0])
      }
      assert.equal(statMode(join(directory, "run/portfolio/log")), 0o750)
      assert.equal(statMode(join(directory, "var/log/portfolio")), 0o750)
      const signozUi = join(directory, "run/portfolio/signoz-ui")
      const signozAccess = decodeAcl(must(readAcl(signozUi, "system.posix_acl_access")))
      const operator = signozAccess.find((item) => item.tag === TAGS.GROUP && item.id === 27)
      assert.equal(operator && permissions(operator), "--x")
      assert.equal(permissions(must(signozAccess.find((item) => item.tag === TAGS.MASK))), "r-x")
      const signozDefault = decodeAcl(must(readAcl(signozUi, "system.posix_acl_default")))
      const defaultOperator = signozDefault.find(
        (item) => item.tag === TAGS.GROUP && item.id === 27
      )
      assert.equal(defaultOperator && permissions(defaultOperator), "rw-")
      for (const service of ["web", "api", "rum"]) {
        const path = join(directory, "run/portfolio", service)
        assert.equal(statMode(path), 0o750, `${service} mode`)
        const access = decodeAcl(must(readAcl(path, "system.posix_acl_access")))
        const worker = access.find((entry) => entry.tag === TAGS.GROUP && entry.id === 33)
        assert.deepEqual(worker && permissions(worker), "--x", `${service} worker access ACL`)
        const mask = access.find((entry) => entry.tag === TAGS.MASK)
        assert.equal(mask && permissions(mask), "r-x", `${service} access mask`)
        const defaults = decodeAcl(must(readAcl(path, "system.posix_acl_default")))
        const byTag = (tag: number, id?: number) =>
          must(defaults.find((entry) => entry.tag === tag && (id === undefined || entry.id === id)))
        assert.equal(permissions(byTag(TAGS.USER_OBJ)), "rw-")
        assert.equal(permissions(byTag(TAGS.GROUP_OBJ)), "---")
        assert.equal(permissions(byTag(TAGS.OTHER)), "---")
        assert.equal(permissions(byTag(TAGS.GROUP, 33)), "rw-")
        assert.equal(permissions(byTag(TAGS.MASK)), "rw-")
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("gives the bound socket the inherited rw- worker ACL and the application sets 0660", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-tmpfiles-socket-"))
    try {
      mkdirSync(join(directory, "etc/tmpfiles.d"), { recursive: true })
      const uid = process.getuid?.() ?? 0
      const gid = process.getgid?.() ?? 0
      const fixture = source
        .split("\n")
        .map((line) => {
          if (!line.startsWith("d ")) return line
          const parts = line.split(/\s+/)
          parts[3] = String(uid)
          parts[4] = String(gid)
          return parts.join(" ")
        })
        .join("\n")
      writeFileSync(join(directory, "etc/tmpfiles.d/portfolio.conf"), fixture)
      const result = spawnSync("systemd-tmpfiles", [`--root=${directory}`, "--create"], {
        encoding: "utf8",
      })
      assert.equal(result.status, 0, result.stderr)
      const socketPath = join(directory, "run/portfolio/web/a.sock")
      const script = `
import os, socket, sys
path = sys.argv[1]
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(path)
mode = os.stat(path).st_mode & 0o7777
access = os.getxattr(path, "system.posix_acl_access").hex()
os.chmod(path, 0o660)
after = os.stat(path).st_mode & 0o7777
access_after = os.getxattr(path, "system.posix_acl_access").hex()
print(f"{mode:o} {after:o}")
print(access, access_after)
server.close()
`
      const bound = spawnSync("python3", ["-c", script, socketPath], { encoding: "utf8" })
      assert.equal(bound.status, 0, bound.stderr)
      const [before, after] = must(bound.stdout.trim().split("\n")[0]).split(" ")
      assert.equal(after, "660")
      const aclLine = must(must(bound.stdout.trim().split("\n")[1]).split(" ")[1])
      const afterAcl = decodeAcl(Buffer.from(aclLine, "hex"))
      const worker = afterAcl.find((entry) => entry.tag === TAGS.GROUP && entry.id === 33)
      assert.equal(worker && permissions(worker), "rw-")
      assert.equal(permissions(must(afterAcl.find((entry) => entry.tag === TAGS.OTHER))), "---")
      assert.equal(permissions(must(afterAcl.find((entry) => entry.tag === TAGS.MASK))), "rw-")
      void before
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not use recursive A/A+ lines as default ACLs and does not grant listing/creation to workers", () => {
    assert.doesNotMatch(source, /^[A]/m)
    assert.doesNotMatch(source, /\bd:.*:rwx\b/)
    for (const line of source.split("\n").filter((line) => /^[daA]/.test(line))) {
      assert.doesNotMatch(line, /\bwww-data:rwx\b/i)
    }
  })
})

const statOwner = (path: string): [number, number] => {
  const result = spawnSync("stat", ["-c", "%u %g", path], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr)
  const [uid, gid] = result.stdout.trim().split(" ").map(Number)
  return [uid ?? 0, gid ?? 0]
}

const statMode = (path: string): number => {
  const result = spawnSync("stat", ["-c", "%a", path], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr)
  return Number.parseInt(result.stdout.trim(), 8)
}
