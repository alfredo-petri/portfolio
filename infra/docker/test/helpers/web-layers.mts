// The texts of the wrong content in the layers and in the configuration of a saved image of the web, also where a
// later layer hides them (Spec 005, CA-48). Nothing is left out by its path: only bytes that are proven to be
// the ones of a known original, a layer of the base image or a file of an installed package.
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync, zstdDecompressSync } from "node:zlib"

import { withoutPublicOrigin } from "./config-origin.mts"
import { searchSavedImage } from "./saved-image.mts"
import {
  type Expected,
  HOMES,
  htmlTextPlaces,
  NOT_FOUND,
  notFoundProblems,
  pageTextProblems,
  searchedBytes,
} from "./web-build.mts"
import { MARKS, placesIn } from "./web-texts.mts"

export type Originals = {
  // The digests of the uncompressed layers of the pinned base image.
  base: readonly string[]
  // Where the same file of a package could be, by its path in the image.
  candidates: (path: string) => readonly string[]
}

// The packages of an installation that the lockfile decided, by name. The image has them in folders of another
// name, so what is compared is the path inside the package, and then every byte.
export const installedPackages = (root: string): Originals["candidates"] => {
  const store = join(root, "node_modules/.pnpm")
  const foldersOf = new Map<string, string[]>()
  const isFolder = (path: string): boolean => {
    try {
      return lstatSync(path).isDirectory()
    } catch {
      return false
    }
  }
  for (const one of readdirSync(store)) {
    const modules = join(store, one, "node_modules")
    if (!isFolder(modules)) continue
    for (const first of readdirSync(modules)) {
      const names = first.startsWith("@")
        ? readdirSync(join(modules, first)).map((name) => `${first}/${name}`)
        : [first]
      for (const name of names) {
        // A link is a package that another folder has.
        if (!isFolder(join(modules, name))) continue
        foldersOf.set(name, [...(foldersOf.get(name) ?? []), join(modules, name)])
      }
    }
  }
  return (path) => {
    const parts = path.split("/")
    if (!path.startsWith("app/node_modules/") || parts.some((part) => /^\.{0,2}$/.test(part)))
      return []
    const [first = "", ...rest] = parts.slice(parts.lastIndexOf("node_modules") + 1)
    const [name, inside] = first.startsWith("@")
      ? [`${first}/${rest[0] ?? ""}`, rest.slice(1)]
      : [first, rest]
    if (inside.length === 0) return []
    return (foldersOf.get(name) ?? []).map((folder) => join(folder, ...inside))
  }
}

const isOriginal = (path: string, body: Buffer, { candidates }: Originals): boolean =>
  candidates(path).some((file) => {
    try {
      const { size } = lstatSync(file)
      return size === body.length && readFileSync(file).equals(body)
    } catch {
      return false
    }
  })

const octal = (field: Buffer): number => {
  const text = field.toString("latin1").replaceAll(/[\0 ]/g, "")
  return /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : Number.NaN
}

// Every byte of a layer: the body of each entry with its path, and the names and whatever is not understood
// without one, so that nothing is ever left out for not being read.
export function* partsOf(tar: Buffer): Generator<{ path?: string; bytes: Buffer }> {
  let long: string | undefined
  for (let at = 0; at < tar.length; ) {
    const header = tar.subarray(at, at + 512)
    if (header.every((byte) => byte === 0)) {
      at += 512
      continue
    }
    const size = octal(header.subarray(124, 136))
    const sum = header.reduce(
      (total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte),
      0
    )
    const [start, end] = [at + 512, at + 512 + size]
    if (octal(header.subarray(148, 156)) !== sum || !(end <= tar.length)) {
      yield { bytes: tar.subarray(at) }
      return
    }
    yield { bytes: header }
    const field = (from: number, to: number) =>
      header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "")
    const type = field(156, 157)
    const bytes = tar.subarray(start, end)
    if (type === "x" || type === "L" || type === "K" || type === "g") {
      if (type === "x")
        long = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(bytes.toString("utf8"))?.[1] ?? long
      if (type === "L") long = bytes.toString("utf8").replace(/\0.*$/s, "")
      yield { bytes }
    } else {
      const prefix = field(345, 500)
      const path = long ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
      long = undefined
      yield { path: path.replace(/^(?:\.?\/)+/, ""), bytes }
    }
    // What fills the last block has to be empty, and is read as well.
    at = start + Math.ceil(size / 512) * 512
    yield { bytes: tar.subarray(end, Math.min(at, tar.length)) }
  }
}

const readLayer = (directory: string, name: string): Buffer => {
  const blob = readFileSync(join(directory, name))
  if (blob[0] === 0x1f && blob[1] === 0x8b) return gunzipSync(blob)
  return blob.length > 4 && blob.readUInt32BE(0) === 0x28b52ffd ? zstdDecompressSync(blob) : blob
}

// Small files are read together, up to this size.
const BATCH = 4 * 1024 * 1024

export const imageTextProblems = (
  directory: string,
  id: string,
  expected: Expected,
  originals: Originals
): string[] => {
  // It proves that every layer is whole and of this image, and looks for the marks in each byte of all of them.
  const { found } = searchSavedImage(
    directory,
    id,
    MARKS.map(({ text }) => text)
  )
  const { Config, Layers } = (
    JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as [
      { Config: string; Layers: string[] },
    ]
  )[0]
  const config = readFileSync(join(directory, Config))
  const { rootfs } = JSON.parse(config.toString("utf8")) as { rootfs: { diff_ids: string[] } }

  const problems = placesIn(withoutPublicOrigin(config, expected.site), expected.sought).map(
    (place) => `${place}: in the configuration`
  )
  const missing = new Set(HOMES.map(([file]) => file))
  for (const [index, name] of Layers.entries()) {
    const where = `in layer ${index + 1} of ${Layers.length}`
    const inLayer = new Set<string>()
    for (const [position, { place, text }] of MARKS.entries()) {
      const isForeign = expected.marks.some((mark) => mark.text === text)
      if (isForeign && found[position]?.layers.includes(index)) inLayer.add(place)
    }
    // The base is the same one in every image, whole and by its digest.
    if (!originals.base.includes(rootfs.diff_ids[index] ?? "")) {
      let batch: Buffer[] = []
      let size = 0
      const search = () => {
        for (const place of placesIn(Buffer.concat(batch), expected.sought)) inLayer.add(place)
        batch = []
        size = 0
      }
      for (const { path, bytes } of partsOf(readLayer(directory, name))) {
        const home = HOMES.find(([file]) => path === `app/dist/${file}`)
        if (home) {
          const [file, locale] = home
          const wrong = pageTextProblems(bytes, expected, locale)
          if (wrong.length === 0) missing.delete(file)
          for (const problem of wrong) inLayer.add(`${file}: ${problem}`)
          continue
        }
        if (path === `app/dist/${NOT_FOUND}`) {
          for (const problem of notFoundProblems(bytes)) inLayer.add(`${NOT_FOUND}: ${problem}`)
        }
        if (path === undefined || !isOriginal(path, bytes, originals)) {
          if (/\.html?$/i.test(path ?? "")) {
            for (const place of htmlTextPlaces(bytes, expected.sought)) inLayer.add(place)
            continue
          }
          // So that a whole file is still one among the others.
          const file = path?.startsWith("app/dist/") ? path.slice("app/dist/".length) : ""
          batch.push(searchedBytes(file, bytes, expected), Buffer.from("\0"))
          size += bytes.length
          if (size >= BATCH) search()
        }
      }
      search()
    }
    problems.push(...[...inLayer].map((problem) => `${problem}: ${where}`))
  }
  return [...problems, ...[...missing].map((file) => `${file}: right in no layer`)]
}
