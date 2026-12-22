import { z } from "zod"

import { LOCALES } from "@portfolio/shared-kernel"

export const contactMessageInputSchema = z.strictObject({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().pipe(z.email()),
  message: z.string().trim().min(10).max(2000),
  locale: z.enum(LOCALES),
})

export type ContactMessageInput = z.infer<typeof contactMessageInputSchema>

export type FieldIssue = { path: string; code: string }

export const toFieldIssues = (error: z.ZodError): FieldIssue[] =>
  error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "",
    code: issue.code,
  }))
