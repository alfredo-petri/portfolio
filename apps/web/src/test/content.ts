/** Invented content for tests. No name, company, project or address here is real. */
export const emptyContent = () => ({
  profile: { en: null, "pt-BR": null } as Record<string, unknown>,
  experience: [] as Record<string, unknown>[],
  projects: [] as Record<string, unknown>[],
  site: {
    channels: { en: null, "pt-BR": null },
    blogInNavigation: { en: false, "pt-BR": false },
    privacyNotice: { en: null, "pt-BR": null },
  } as Record<string, unknown>,
})

export const experienceItem = (overrides: Record<string, unknown> = {}) => ({
  id: "example-company",
  start: "2024-03",
  end: null,
  technologies: ["Example DB"],
  text: {
    en: {
      organization: "Example Company",
      role: "Example role",
      summary: "Example summary.",
      results: ["Example result."],
    },
    "pt-BR": null,
  },
  ...overrides,
})

export const projectItem = (overrides: Record<string, unknown> = {}) => ({
  id: "example-project",
  stack: ["Example DB"],
  links: {},
  featured: false,
  type: "web",
  text: {
    en: { slug: "example-project", title: "Example project", description: "Example text." },
    "pt-BR": null,
  },
  ...overrides,
})

export const profileText = (overrides: Record<string, unknown> = {}) => ({
  headline: "Example headline",
  introduction: "Example introduction.",
  ...overrides,
})
