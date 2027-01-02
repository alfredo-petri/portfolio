import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { canonicalJson } from "./crypto.ts"
import { fsDurability } from "./durability.ts"
import { assertPrivateFile, writePrivateJson } from "./private-files.ts"
import { pathExists } from "./path-exists.ts"

const sealedSchema = z.strictObject({
  content: z.unknown(),
  mac: z.string().regex(/^[0-9a-f]{64}$/),
})

// What one stage promises to the next is only trusted when it was written with the age identity of
// the owner, which every stage already needs and which never stays in the working directory. The
// file name is part of the seal, so one file never stands for another.
export const createSealedState = (directory: string, ageIdentity: string) => {
  const key = Buffer.from(hkdfSync("sha256", ageIdentity, "", "portfolio restoration state v1", 32))
  const sealOf = (name: string, content: unknown): string =>
    createHmac("sha256", key).update(canonicalJson({ name, content })).digest("hex")
  return {
    read: <T>(name: string, schema: z.ZodType<T>): T | null => {
      const path = join(directory, name)
      if (!pathExists(path)) return null
      assertPrivateFile(path, "restoration state")
      let value: unknown
      try {
        value = JSON.parse(readFileSync(path, "utf8"))
      } catch {
        throw new Error("restoration state is not readable")
      }
      const sealed = sealedSchema.safeParse(value)
      if (
        !sealed.success ||
        !timingSafeEqual(
          Buffer.from(sealed.data.mac, "hex"),
          Buffer.from(sealOf(name, sealed.data.content), "hex")
        )
      ) {
        throw new Error("restoration state was not written with this age identity, or was changed")
      }
      return schema.parse(sealed.data.content)
    },
    write: (name: string, content: unknown): void =>
      writePrivateJson(directory, name, { content, mac: sealOf(name, content) }, fsDurability),
  }
}
