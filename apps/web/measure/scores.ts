import { MeasurementError } from "./failures.ts"

/**
 * The score of a category as Lighthouse shows it, and the integers that it comes from. Lighthouse rounds the
 * average of the audits to two places, so it shows 0.946 as 0.95; the limit is about the average. Each audit
 * already came rounded to two places, and what it was before is not here.
 */
export interface CategoryScore {
  readonly score: number
  /** Each audit in hundredths by its weight, added up. */
  readonly points: number
  readonly weight: number
}
export type Category = "performance" | "accessibility"

const FLOOR = 95

/**
 * What the pinned Lighthouse can give, in a navigation. The five metrics always count, and their weights are
 * multiples of 5. Up to 52 audits of accessibility count, the ones that apply, and each passes or fails.
 */
const LIMITS = {
  performance: { least: 100, most: 100, unit: 5 },
  accessibility: { least: 1, most: 367, unit: 100 },
} as const satisfies Record<Category, object>

const isHundredths = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1 && Math.round(value * 100) / 100 === value

/** Whether the integers can be of this category, and the score can be theirs. */
export const isScoreOf = (name: Category, value: unknown): value is CategoryScore => {
  if (typeof value !== "object" || value === null) return false
  const { score, points, weight } = value as Record<keyof CategoryScore, unknown>
  const { least, most, unit } = LIMITS[name]
  if (!Number.isSafeInteger(points) || !Number.isSafeInteger(weight)) return false
  const [sum, by] = [Number(points), Number(weight)]
  if (by < least || by > most || sum < 0 || sum > 100 * by || sum % unit !== 0) return false
  if (!isHundredths(score)) return false
  // Lighthouse adds in floating point, so an exact half goes to either side. Nothing else is that near.
  const twiceTheRest = 2 * (sum % by)
  const above = Math.round(score * 100) - Math.floor(sum / by)
  return (above === 0 && twiceTheRest <= by) || (above === 1 && twiceTheRest >= by)
}

/** Whether the average reaches the limit before it is rounded, only with integers. */
export const reachesFloor = ({ points, weight }: CategoryScore): boolean => points >= FLOOR * weight

/** The average with four places, cut and not rounded: one below the limit is never shown as the limit. */
export const exactOf = ({ points, weight }: CategoryScore): number =>
  Math.floor((points * 100) / weight) / 10_000

interface Report {
  readonly score: number | null
  readonly auditRefs: readonly { readonly id: string; readonly weight: number }[]
}

/** From the report, where the weight of an audit that does not apply is already 0. */
export const scoreOf = (
  name: Category,
  category: Report | undefined,
  audits: Readonly<Record<string, { readonly score: number | null } | undefined>>
): CategoryScore | null => {
  if (!category || category.score === null) return null
  const counted = category.auditRefs.filter(({ weight }) => weight > 0)
  // Lighthouse shows 0 when nothing applies.
  if (counted.length === 0) return null
  const told = {
    score: category.score,
    points: counted.reduce((total, { id, weight }) => {
      const score = audits[id]?.score
      return total + (isHundredths(score) ? Math.round(score * 100) * weight : Number.NaN)
    }, 0),
    weight: counted.reduce((total, { weight }) => total + weight, 0),
  }
  return publicScore(name, told)
}

/** Only the numbers, or none. A score that contradicts its audits is not a low one: it is not a measurement. */
export const publicScore = (name: Category, value: unknown): CategoryScore | null => {
  if (value === null) return null
  if (!isScoreOf(name, value)) throw new MeasurementError("a score contradicts its audits")
  const { score, points, weight } = value
  return { score, points, weight }
}
