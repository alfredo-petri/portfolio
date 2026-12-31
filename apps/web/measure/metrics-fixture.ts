import type { Metrics } from "./metrics.ts"

/** Invented numbers, and not the ones of any run. They add up to 9,160, an average of 0.916. */
export const METRICS = {
  FCP: { value: 2_000.5, score: 0.9, weight: 10, points: 900 },
  LCP: { value: 3_000.25, score: 0.8, weight: 25, points: 2_000 },
  TBT: { value: 150, score: 0.92, weight: 30, points: 2_760 },
  CLS: { value: 0, score: 1, weight: 25, points: 2_500 },
  SI: { value: 3_000, score: 1, weight: 10, points: 1_000 },
  total: 9_160,
} as const satisfies Metrics

/** The score of that sample, as Lighthouse shows it and with what it is made of. */
export const PERFORMANCE = { score: 0.92, points: 9_160, weight: 100 }
