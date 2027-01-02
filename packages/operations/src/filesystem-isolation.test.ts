import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  inspectOriginIsolation,
  isHardwareBacked,
  isVolumeMount,
  parseMountInfo,
  relateLocations,
  removeTreeWithinMount,
  resolveLinks,
  type DataLocation,
} from "./filesystem-isolation.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-filesystem-isolation-"))
  roots.push(root)
  return root
}

const at = (device: string, path: string, fsType = "ext4"): DataLocation => ({
  device,
  path,
  fsType,
})

describe("data locations behind mounts", () => {
  it("reads escaped mount points and refuses a table it cannot understand", () => {
    expect(
      parseMountInfo(
        "36 35 8:1 /srv/with\\040space /mnt/a\\040b rw,noatime master:1 - ext4 /dev/sda1 rw\n"
      )
    ).toEqual([
      {
        id: "36",
        device: "8:1",
        root: "/srv/with space",
        mountPoint: "/mnt/a b",
        fsType: "ext4",
      },
    ])
    expect(() => parseMountInfo("")).toThrow(/empty/)
    expect(() => parseMountInfo("36 35 8:1 /\n")).toThrow(/not readable/)
  })

  it("treats overlap in either direction on one filesystem as shared data", () => {
    const hardware = () => true
    const origin = at("8:1", "/volumes/origin")
    expect(relateLocations(origin, at("8:1", "/volumes/origin/18/docker"), hardware)).toBe("shared")
    expect(relateLocations(origin, at("8:1", "/volumes"), hardware)).toBe("shared")
    expect(relateLocations(origin, at("8:1", "/volumes/origin-2"), hardware)).toBe("separate")
    expect(relateLocations(origin, at("8:2", "/volumes/origin"), hardware)).toBe("separate")
  })

  it("does not trust filesystems or devices that can keep their content inside the other tree", () => {
    const origin = at("8:1", "/volumes/origin")
    const hardware = (device: string) => device.startsWith("8:")
    // A loop device over an image stored in the origin.
    expect(relateLocations(origin, at("7:0", "/"), hardware)).toBe("unverifiable")
    expect(relateLocations(at("7:0", "/"), at("8:1", "/active"), hardware)).toBe("unverifiable")
    for (const fsType of ["overlay", "fuse.bindfs", "nfs4", "zfs", "unknown"]) {
      expect(relateLocations(origin, at("0:50", "/", fsType), hardware), fsType).toBe(
        "unverifiable"
      )
    }
    expect(
      relateLocations(at("0:50", "/a", "fuse.bindfs"), at("0:50", "/b", "fuse.bindfs"), hardware)
    ).toBe("unverifiable")
    expect(relateLocations(origin, at("0:60", "/", "tmpfs"), hardware)).toBe("separate")
    expect(relateLocations(origin, at("0:5", "/", "proc"), hardware)).toBe("separate")
  })

  it("follows partitions and stacked devices down to real hardware", () => {
    const sys = makeRoot()
    const block = join(sys, "dev/block")
    mkdirSync(block, { recursive: true })
    const device = (
      path: string,
      id: string,
      options: { hardware?: boolean; slaves?: string[] }
    ) => {
      const directory = join(sys, "devices", path)
      mkdirSync(join(directory, "slaves"), { recursive: true })
      if (options.hardware) mkdirSync(join(directory, "device"))
      for (const slave of options.slaves ?? []) {
        symlinkSync(join(sys, "devices", slave), join(directory, "slaves", slave))
      }
      symlinkSync(directory, join(block, id))
    }
    device("sda", "8:0", { hardware: true })
    mkdirSync(join(sys, "devices/sda/sda1"))
    writeFileSync(join(sys, "devices/sda/sda1/partition"), "1")
    symlinkSync(join(sys, "devices/sda/sda1"), join(block, "8:1"))
    device("loop0", "7:0", {})
    device("dm-0", "252:0", { slaves: ["sda"] })
    device("dm-1", "252:1", { slaves: ["sda", "loop0"] })
    expect(isHardwareBacked("8:1", sys)).toBe(true)
    expect(isHardwareBacked("252:0", sys)).toBe(true)
    expect(isHardwareBacked("7:0", sys)).toBe(false)
    expect(isHardwareBacked("252:1", sys)).toBe(false)
    expect(isHardwareBacked("9:9", sys)).toBe(false)
  })

  it("tells a volume in use from the view that host services have of the disk", () => {
    const table = (...lines: string[]) =>
      parseMountInfo(
        lines
          .map((line, index) => {
            const [device, root, mountPoint, type] = line.split(" ")
            return `${index + 1} 0 ${device} ${root} ${mountPoint} rw - ${type} source rw`
          })
          .join("\n")
      )
    const inUse = (host: string, ...lines: string[]): boolean => {
      const mounts = table(...lines)
      return isVolumeMount(mounts.at(-1)!, mounts, table(host)[0]!)
    }
    const host = "8:1 / / ext4"
    // Services of the host: the plain namespace, a private one, a second disk and a snap.
    expect(inUse(host, host)).toBe(false)
    expect(inUse(host, host, "8:1 /var /var ext4")).toBe(false)
    expect(inUse(host, host, "8:17 / /srv ext4")).toBe(false)
    expect(inUse(host, "7:1 / / squashfs", "8:1 / /var/lib/snapd/hostfs ext4")).toBe(false)
    expect(inUse("0:30 /@ / btrfs", "0:30 /@ / btrfs", "0:30 /@/var /var btrfs")).toBe(false)
    // Containers, whatever their root filesystem, and a bind to another path.
    const volume = "8:1 /docker/volumes/origin/_data /var/lib/postgresql ext4"
    expect(inUse(host, "0:50 / / overlay", volume)).toBe(true)
    expect(inUse(host, "8:1 /docker/vfs/dir/a / ext4", volume)).toBe(true)
    expect(inUse(host, host, volume)).toBe(true)
    expect(inUse(host, "0:50 / / overlay", "8:17 / /var/lib/postgresql ext4")).toBe(true)
    expect(inUse(host, "0:50 / / overlay", "8:1 /var /var ext4")).toBe(true)
  })

  it("resolves links whose destination no longer exists", () => {
    const root = makeRoot()
    symlinkSync(join(root, "gone"), join(root, "first"))
    symlinkSync("first/tablespace", join(root, "second"))
    expect(resolveLinks(join(root, "second"))).toBe(join(root, "gone/tablespace"))
    symlinkSync("loop", join(root, "loop"))
    expect(() => resolveLinks(join(root, "loop"))).toThrow(/cannot be resolved/)
  })
})

describe("origin inspection", () => {
  it("refuses when the active database cannot be read completely", () => {
    const root = makeRoot()
    mkdirSync(join(root, "origin"))
    mkdirSync(join(root, "active"))
    symlinkSync("loop", join(root, "active/loop"))
    expect(
      inspectOriginIsolation({
        targetPath: join(root, "origin"),
        activePath: join(root, "active"),
        stateDirectory: join(root, "state"),
      })
    ).toBe("unverifiable")
  })

  it("removes only the directory with the expected identity", () => {
    const root = makeRoot()
    const target = join(root, "origin")
    mkdirSync(target)
    writeFileSync(join(target, "data"), "kept")
    expect(() =>
      removeTreeWithinMount(target, { dev: "1", ino: "1", birthtime: null, fingerprint: "" })
    ).toThrow()
    expect(
      inspectOriginIsolation({ targetPath: target, stateDirectory: join(root, "state") })
    ).toBe("isolated")
  })
})
