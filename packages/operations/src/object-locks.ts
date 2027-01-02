const DAY_MS = 24 * 60 * 60 * 1000

// Bucket locks by prefix (Spec 004, 8.1). An object cannot be changed or removed before the end.
export type ObjectLockDays = { daily: number; weekly: number; monthly: number; erasures: number }
export const DEFAULT_LOCK_DAYS: ObjectLockDays = {
  daily: 7,
  weekly: 28,
  monthly: 92,
  erasures: 100,
}

export const lockEndOf = (createdAtMs: number, days: number): number => createdAtMs + days * DAY_MS

// Whether the lock of an object certainly ended. Without a creation time nothing is proved.
export const lockEnded = (
  createdAtMs: number | null | undefined,
  days: number,
  nowMs: number
): boolean => nowMs >= lockEndOf(createdAtMs ?? Number.NaN, days)
