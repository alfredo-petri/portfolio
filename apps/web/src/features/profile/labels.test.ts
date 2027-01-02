import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { MESSAGES } from "@/i18n/messages"
import type { Locale } from "@/i18n/routes"
import { emptyContent, experienceItem, profileText } from "@/test/content"
import { type RenderedPage, renderPage } from "@/test/render"

import AboutContent from "./about/AboutContent.astro"
import ExperienceContent from "./experience/ExperienceContent.astro"

/** Invented content, with every field that has a label. */
const PROFILE = profileText({
  biography: ["Fictional biography."],
  specialties: ["Fictional specialty"],
  credentials: ["Fictional credential"],
  professionalLinks: [
    { kind: "email", url: "mailto:fictional@example.org" },
    { kind: "linkedin", url: "https://example.org/fictional-network" },
    { kind: "github", url: "https://example.com/fictional-code" },
  ],
})

const TEXT = {
  organization: "Fictional organization",
  role: "Fictional role",
  summary: "Fictional summary.",
  results: ["Fictional result."],
}

const content = parseContent(
  {
    ...emptyContent(),
    profile: { en: PROFILE, "pt-BR": PROFILE },
    experience: [experienceItem({ text: { en: TEXT, "pt-BR": TEXT } })],
  },
  new Date("2026-06-15T00:00:00Z")
)

const textsOf = (document: RenderedPage, selector: string) =>
  [...document.querySelectorAll(selector)].map((element) =>
    element.textContent?.replace(/\s+/g, " ").trim()
  )

interface Expected {
  locale: Locale
  sections: string[]
  links: string[]
  period: string[]
  fields: string[]
}

const EXPECTED: Expected[] = [
  {
    locale: "en",
    sections: ["Specialties", "Credentials", "Professional links"],
    links: ["Email", "LinkedIn", "GitHub"],
    period: ["Period", "2024-03 – present"],
    fields: ["Results", "Technologies"],
  },
  {
    locale: "pt-BR",
    sections: ["Especialidades", "Credenciais", "Links profissionais"],
    links: ["E-mail", "LinkedIn", "GitHub"],
    period: ["Período", "2024-03 – atual"],
    fields: ["Resultados", "Tecnologias"],
  },
]

describe.each(EXPECTED)("labels of the profile in $locale (RG6)", (expected) => {
  const { locale } = expected

  it("names the sections and the links of the about content (RS1)", async () => {
    const document = await renderPage(AboutContent, "/", {
      profile: content.profile[locale],
      labels: MESSAGES[locale].about,
    })
    expect(textsOf(document, "h2")).toEqual(expected.sections)
    expect(textsOf(document, "a")).toEqual(expected.links)
  })

  it("names the period, the fields and the current item (RE1, RE2)", async () => {
    const document = await renderPage(ExperienceContent, "/", {
      experience: content.experience,
      locale,
      labels: MESSAGES[locale].experience,
    })
    expect(textsOf(document, "dt, dd")).toEqual(expected.period)
    expect(textsOf(document, "h3")).toEqual(expected.fields)
  })
})
