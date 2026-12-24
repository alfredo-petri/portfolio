import type pg from "pg"

export type Clock = { now(): Promise<Date> }

export type ClockQuery = {
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>
}

export type UtcTimestamp = `${number}-${number}-${number}T${number}:${number}:${number}.${number}Z`

export const toUtcTimestamp = (date: Date): UtcTimestamp => {
  if (Number.isNaN(date.getTime())) throw new Error("invalid timestamp")
  return date.toISOString() as UtcTimestamp
}

// The shared operation clock: snapshotAt, coverageAt and every deadline derive from PostgreSQL, the
// only clock common to all jobs, hosts and restarts. Tests inject their own implementation.
export class PostgresClock implements Clock {
  private readonly queryable: ClockQuery

  constructor(queryable: pg.Pool | pg.Client | ClockQuery) {
    this.queryable = queryable as ClockQuery
  }

  async now(): Promise<Date> {
    const { rows } = await this.queryable.query("select clock_timestamp() as now")
    const value = rows[0]?.now
    const date = value instanceof Date ? value : new Date(typeof value === "string" ? value : "")
    if (Number.isNaN(date.getTime())) throw new Error("database clock returned no valid instant")
    return date
  }
}

// Controlled clock for tests of deadlines and coverage; production code uses PostgresClock.
export class ManualClock implements Clock {
  private current: Date

  constructor(initial: Date | string | number) {
    const date = initial instanceof Date ? new Date(initial.getTime()) : new Date(initial)
    if (Number.isNaN(date.getTime())) throw new Error("invalid manual clock instant")
    this.current = date
  }

  async now(): Promise<Date> {
    return new Date(this.current.getTime())
  }

  set(instant: Date | string | number): void {
    const date = instant instanceof Date ? new Date(instant.getTime()) : new Date(instant)
    if (Number.isNaN(date.getTime())) throw new Error("invalid manual clock instant")
    this.current = date
  }

  advance(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds)
  }
}
