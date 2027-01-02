import type { SiteContent } from "@/content/schema"
import type { Locale } from "@/i18n/routes"

type ExperienceItem = SiteContent["experience"][number]
type ExperienceText = NonNullable<ExperienceItem["text"][Locale]>

/** An item of the experience with its text in a single language. */
export type ExperienceEntry = Omit<ExperienceItem, "text"> & ExperienceText

/** Later than any month that the schema accepts. */
const CURRENT = "9999-99"

/** For the order only: a year alone counts as its January. */
const monthOf = (date: string): string => (date.length === "YYYY".length ? `${date}-01` : date)

const ascending = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1)

const endOf = ({ end }: ExperienceItem): string => (end === null ? CURRENT : monthOf(end))

const byMostRecent = (a: ExperienceItem, b: ExperienceItem): number =>
  ascending(endOf(b), endOf(a)) ||
  ascending(monthOf(b.start), monthOf(a.start)) ||
  ascending(a.id, b.id)

/** Items with a version in the language, from the most recent to the oldest (RE1). */
export const selectExperience = (
  items: readonly ExperienceItem[],
  locale: Locale
): ExperienceEntry[] =>
  items.toSorted(byMostRecent).flatMap(({ text, ...item }) => {
    const localized = text[locale]
    return localized === null ? [] : [{ ...item, ...localized }]
  })
