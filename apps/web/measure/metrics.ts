/** The five metrics that make the score of performance in the pinned Lighthouse, with their weights. */
const METRICS = [
  { name: "FCP", id: "first-contentful-paint", weight: 10, unit: "millisecond" },
  { name: "LCP", id: "largest-contentful-paint", weight: 25, unit: "millisecond" },
  { name: "TBT", id: "total-blocking-time", weight: 30, unit: "millisecond" },
  { name: "CLS", id: "cumulative-layout-shift", weight: 25, unit: "unitless" },
  { name: "SI", id: "speed-index", weight: 10, unit: "millisecond" },
] as const

/** Only numbers. `points` is the score in hundredths by its weight, as in scores.ts. */
export interface Metric {
  readonly value: number
  readonly score: number
  readonly weight: number
  readonly points: number
}
/** What the log says of a run, and nothing else of its report. What is not valid is not there. */
export type Metrics = Readonly<Record<(typeof METRICS)[number]["name"], Metric | null>> & {
  /** The points of the category, or nothing if a metric is missing or something else counts too. */
  readonly total: number | null
}

const NONE: Metrics = { FCP: null, LCP: null, TBT: null, CLS: null, SI: null, total: null }

interface Category {
  readonly auditRefs: readonly { readonly id: string; readonly weight: number }[]
}
type Audits = Readonly<
  Record<
    string,
    | {
        readonly score: number | null
        readonly numericValue?: number
        readonly numericUnit?: string
      }
    | undefined
  >
>

/** A report that cannot be read has nothing to say, and its error is not told either. */
const readable = <T>(read: () => T | null): T | null => {
  try {
    return read()
  } catch {
    return null
  }
}

const metricOf = (
  category: Category | undefined,
  audits: Audits,
  { id, weight, unit }: (typeof METRICS)[number]
): Metric | null => {
  const [own, ...others] = category?.auditRefs.filter((ref) => ref.id === id) ?? []
  const { score, numericValue: value, numericUnit } = audits[id] ?? {}
  if (own?.weight !== weight || others.length > 0 || numericUnit !== unit) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  if (typeof score !== "number" || !(score >= 0 && score <= 1)) return null
  const hundredths = Math.round(score * 100)
  return hundredths / 100 === score ? { value, score, weight, points: hundredths * weight } : null
}

/** The metrics of a report, whatever it has. It never fails, and never adds up only a part of them. */
export const metricsOf = (category: Category | undefined, audits: Audits): Metrics => {
  const found = METRICS.map((metric) => readable(() => metricOf(category, audits, metric)))
  const [FCP = null, LCP = null, TBT = null, CLS = null, SI = null] = found
  const total = readable(() => {
    const counted = category?.auditRefs.filter(({ weight }) => weight !== 0) ?? []
    if (counted.length !== METRICS.length) return null
    return found.reduce<number | null>(
      (sum, metric) => (sum === null || metric === null ? null : sum + metric.points),
      0
    )
  })
  return { FCP, LCP, TBT, CLS, SI, total }
}

/** The line of a sample. Its total has to be the one of the sample too, when the sample has one. */
export const metricsLine = (sample: string, metrics: Metrics = NONE, points?: number): string => {
  const told = METRICS.map(({ name, unit }) => {
    const metric = metrics[name]
    if (metric === null) return `${name} unavailable`
    const value = `${metric.value}${unit === "millisecond" ? " ms" : ""}`
    return `${name} ${value}, score ${metric.score}, weight ${metric.weight}, points ${metric.points}`
  })
  const { total } = metrics
  const isWhole = total !== null && (points === undefined || points === total)
  told.push(`total ${isWhole ? `${total} of 10000` : "unavailable"}`)
  return `metrics of ${sample}: ${told.join("; ")}`
}
