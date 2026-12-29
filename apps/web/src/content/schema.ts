import { z } from "zod"

import { LOCALES } from "../i18n/routes.ts"

const text = z.string().refine((value) => value.trim() !== "", "must not be blank")

/** Both languages are always declared; `null` means that there is no version in that language. */
const localized = <T extends z.ZodType>(value: T) =>
  z.strictObject({ en: value.nullable(), "pt-BR": value.nullable() })

const kebabCase = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must use lowercase letters, digits and single hyphens")

/** `https:example.com` would be read as a relative link by the browser, so the slashes count. */
const isHttpsUrl = (value: string): boolean =>
  /^https:\/\/[^\s\\]+$/.test(value) && URL.canParse(value)

const isMailtoUrl = (value: string): boolean =>
  value.startsWith("mailto:") && z.email().safeParse(value.slice("mailto:".length)).success

const httpsUrl = z.string().refine(isHttpsUrl, "must be an absolute https: URL")
const mailtoUrl = z.string().refine(isMailtoUrl, "must be mailto: with one address")

const channel = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("email"), url: mailtoUrl }),
  z.strictObject({ kind: z.literal("linkedin"), url: httpsUrl }),
  z.strictObject({ kind: z.literal("github"), url: httpsUrl }),
])

const mediaRef = z.strictObject({
  key: z
    .string()
    .regex(
      /^site(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/,
      "must be a canonical lowercase path under site/"
    ),
  alt: text,
})

const profile = localized(
  z.strictObject({
    headline: text,
    introduction: text,
    photo: mediaRef.optional(),
    professionalLinks: z.array(channel).optional(),
    biography: z.array(text).optional(),
    specialties: z.array(text).optional(),
    credentials: z.array(text).optional(),
  })
)

const yearOrMonth = z
  .string()
  .regex(/^(?!0000)\d{4}(?:-(?:0[1-9]|1[0-2]))?$/, "must be a year (YYYY) or a month (YYYY-MM)")

/** Compares at the precision that both dates have: 2024 is neither before nor after 2024-05. */
const isAfter = (date: string, other: string): boolean => {
  const precision = Math.min(date.length, other.length)
  return date.slice(0, precision) > other.slice(0, precision)
}

const experienceItem = (buildMonth: string) => {
  const pastOrPresent = yearOrMonth.refine(
    (date) => !isAfter(date, buildMonth),
    "must not be after the month of the build"
  )
  return z
    .strictObject({
      id: kebabCase,
      start: pastOrPresent,
      end: pastOrPresent.nullable(),
      technologies: z.array(text).min(1),
      text: localized(
        z.strictObject({
          organization: text,
          role: text,
          summary: text,
          results: z.array(text).min(1),
        })
      ),
    })
    .refine(({ start, end }) => end === null || !isAfter(start, end), {
      path: ["end"],
      message: "must not be before the start",
    })
}

const project = z.strictObject({
  id: kebabCase,
  stack: z.array(text).min(1),
  links: z.strictObject({ github: httpsUrl.optional(), live: httpsUrl.optional() }),
  featured: z.boolean(),
  type: z.enum(["web", "mobile", "api", "library", "other"]),
  text: localized(z.strictObject({ slug: kebabCase, title: text, description: text })),
})

const site = z.strictObject({
  channels: localized(z.array(channel)),
  blogInNavigation: z.strictObject({ en: z.boolean(), "pt-BR": z.boolean() }),
  privacyNotice: localized(
    z.strictObject({ stored: text, purpose: text, retention: text, erasure: text })
  ),
  shareImage: localized(mediaRef).optional(),
})

/** Reports each value that already appeared in an earlier item. */
const refuseRepeated = <T>(
  items: readonly T[],
  valueOf: (item: T) => string | undefined,
  path: readonly string[],
  context: z.RefinementCtx
): void => {
  const seen = new Set<string>()
  items.forEach((item, index) => {
    const value = valueOf(item)
    if (value === undefined) return
    if (seen.has(value)) {
      context.addIssue({ code: "custom", path: [index, ...path], message: "is repeated" })
    }
    seen.add(value)
  })
}

/** One key for each file of `apps/web/content/`. */
const siteContent = (buildMonth: string) =>
  z.strictObject({
    profile,
    experience: z.array(experienceItem(buildMonth)).superRefine((items, context) => {
      refuseRepeated(items, ({ id }) => id, ["id"], context)
    }),
    projects: z.array(project).superRefine((items, context) => {
      refuseRepeated(items, ({ id }) => id, ["id"], context)
      for (const locale of LOCALES) {
        refuseRepeated(items, (item) => item.text[locale]?.slug, ["text", locale, "slug"], context)
      }
    }),
    site,
  })

export type SiteContent = z.infer<ReturnType<typeof siteContent>>

/** The name of an unknown key is free text from the file, so the message only counts it. */
const describeUnknownKeys = (parent: unknown, unknown: readonly string[]): string => {
  const keys = Object.keys(parent ?? {})
  // JavaScript lists integer keys first, whatever their place in the file.
  const inFileOrder = !keys.some((key) => /^\d+$/.test(key))
  const numbers = unknown.map((key) => keys.indexOf(key) + 1).join(", ")
  const plural = unknown.length > 1
  const count = plural ? `${unknown.length} unknown keys` : "an unknown key"
  const position = ` (number${plural ? "s" : ""} ${numbers} of ${keys.length})`
  return `has ${count}${inFileOrder ? position : ""}`
}

const valueAt = (root: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined,
    root
  )

/** The path holds only names of the schema and positions of lists. */
const describeIssue = (files: unknown, issue: z.core.$ZodIssue): string => {
  const [file, ...field] = issue.path
  const message =
    issue.code === "unrecognized_keys"
      ? describeUnknownKeys(valueAt(files, issue.path), issue.keys)
      : issue.message
  return [`${String(file)}.json`, ...(field.length > 0 ? [field.join(".")] : []), message].join(
    ": "
  )
}

export const invalidContent = (problems: readonly string[]): Error =>
  new Error(`Invalid site content in apps/web/content:\n  ${problems.join("\n  ")}`)

/** Validates the content files. The error never repeats a text that came from them. */
export const parseContent = (
  files: Readonly<Record<keyof SiteContent, unknown>>,
  now: Date
): SiteContent => {
  const result = siteContent(now.toISOString().slice(0, "YYYY-MM".length)).safeParse(files)
  if (result.success) return result.data
  throw invalidContent(result.error.issues.map((issue) => describeIssue(files, issue)))
}
