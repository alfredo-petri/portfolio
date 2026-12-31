import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

// The blobs of an OCI layout that have the text: layers, also the ones that a later one hides,
// configuration and attestations. A file is contiguous inside a layer once it is decompressed.
export const blobsWithText = (layout: string, text: string): string[] => {
  const directory = join(layout, "blobs", "sha256")
  const blobs = readdirSync(directory).sort()
  if (blobs.length === 0) throw new Error(`${directory} has no blobs`)
  return blobs.filter((name) => {
    const bytes = readFileSync(join(directory, name))
    const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b
    return (compressed ? gunzipSync(bytes) : bytes).includes(text)
  })
}
