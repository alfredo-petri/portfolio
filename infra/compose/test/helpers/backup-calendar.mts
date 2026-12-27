// Calendar of the remote backup manifests published by the test scenario (Spec 004, T13/T14 and
// decision D-003): one external backup on an empty bucket creates its daily set and publishes the
// weekly copy on Sunday UTC and the monthly copy on the last day of the month UTC. On other days
// the weekly/monthly step only compensates a period that already has a successful daily backup.
// This helper computes the expected set from the backup day(s) without importing the product code.

const DAY_MS = 24 * 60 * 60 * 1000
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

const parseDay = (day: string): Date => {
  const match = DAY_PATTERN.exec(day)
  if (!match) throw new Error(`backup day is invalid: ${day}`)
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, date))
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== date
  ) {
    throw new Error(`backup day is invalid: ${day}`)
  }
  return parsed
}

const formatDay = (date: Date): string => date.toISOString().slice(0, 10)

const addDays = (day: string, delta: number): string =>
  formatDay(new Date(parseDay(day).getTime() + delta * DAY_MS))

const isoWeekKey = (day: string): string => {
  const date = parseDay(day)
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const weekday = target.getUTCDay() || 7
  target.setUTCDate(target.getUTCDate() + 4 - weekday)
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((target.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7)
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`
}

const monthKey = (day: string): string => day.slice(0, 7)

const previousMonthKey = (day: string): string => {
  const date = parseDay(day)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + 1
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`
}

const isSunday = (day: string): boolean => parseDay(day).getUTCDay() === 0

const isLastDayOfMonth = (day: string): boolean => {
  const date = parseDay(day)
  const next = new Date(date.getTime() + DAY_MS)
  return next.getUTCMonth() !== date.getUTCMonth()
}

const weeklyPeriods = (day: string): string[] => {
  const previous = isoWeekKey(addDays(day, -7))
  return isSunday(day) ? [previous, isoWeekKey(day)] : [previous]
}

const monthlyPeriods = (day: string): string[] => [
  isLastDayOfMonth(day) ? monthKey(day) : previousMonthKey(day),
]

const inPeriod = (kind: "weekly" | "monthly", period: string, day: string): boolean =>
  kind === "weekly" ? isoWeekKey(day) === period : monthKey(day) === period

const manifestKey = (kind: "daily" | "weekly" | "monthly", period: string): string =>
  `${kind}/${period}/backup-manifest.json`

// Processes the successful external backups in chronological order. A repeated day is idempotent,
// like a same-day retry; a later day may compensate an earlier period from its stored daily sets.
export const expectedRemoteBackupManifests = (backupDays: readonly string[]): string[] => {
  const manifests = new Set<string>()
  const dailyDays: string[] = []
  for (const day of backupDays) {
    parseDay(day)
    manifests.add(manifestKey("daily", day))
    if (!dailyDays.includes(day)) dailyDays.push(day)
    for (const kind of ["weekly", "monthly"] as const) {
      const periods = kind === "weekly" ? weeklyPeriods(day) : monthlyPeriods(day)
      for (const period of periods) {
        const key = manifestKey(kind, period)
        if (manifests.has(key)) continue
        const hasCandidate = dailyDays.some(
          (dailyDay) => dailyDay <= day && inPeriod(kind, period, dailyDay)
        )
        if (hasCandidate) manifests.add(key)
      }
    }
  }
  return [...manifests].sort()
}

export const expectedRemoteBackupManifestCount = (backupDays: readonly string[]): number =>
  expectedRemoteBackupManifests(backupDays).length
