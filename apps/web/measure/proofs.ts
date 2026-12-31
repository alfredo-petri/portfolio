import { createHash } from "node:crypto"

import type { PageBody } from "./page-state.ts"

// The plan and the samples say each text of a page only by a digest, so that none of them is in a file, a
// log or a report. A digest does not hide a text that somebody can guess. It has the name of its field, so
// the right text in another place proves nothing.

export interface Proof {
  readonly sha256: string
}

/** What the plan says of a page that has nothing to show but its heading. Nothing reads it in a page. */
export interface HeadingOnly {
  readonly headingOnly: true
}
export const HEADING_ONLY: HeadingOnly = { headingOnly: true }

const digestOf = (field: string, value: unknown): Proof => ({
  sha256: createHash("sha256")
    .update(JSON.stringify(["portfolio-measurement-13", field, value]))
    .digest("hex"),
})

export type TextField = "title" | "description" | "heading"
export const proofOfText = (field: TextField, text: string): Proof => digestOf(field, text)
export const proofOfBody = (body: PageBody): Proof => digestOf("body", body)

export const isBlank = (text: string): boolean => text.trim() === ""

/** Every part has to show something: an empty body would be equal to the one of a page that shows nothing. */
export const isBody = (value: unknown): value is PageBody =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (part) =>
      Array.isArray(part) &&
      part.every((text) => typeof text === "string") &&
      part.slice(1).some((text: string) => !isBlank(text))
  )

export const isProof = (body: Proof | HeadingOnly): body is Proof => "sha256" in body
