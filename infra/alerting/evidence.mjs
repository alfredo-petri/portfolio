// Reads the evidence files that decide the heartbeat. The evaluator applies the same rules in Python,
// and one table of cases in the tests runs against both. A missing file gives undefined; one that
// exists and is not exactly what its writer leaves there throws.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"

const HOUR = 3_600
const DAY = 24 * HOUR
const CLOCK_TOLERANCE = 60
const MAX_BYTES = 1024 * 1024
// No evidence is older than the project: 2026-01-01.
const EPOCH = 1_767_225_600
// How long after its end each job may count for. A backup may end at midnight UTC and counts until
// 36 hours after the schedule of 03:00 of that day.
const MAX_VALIDITY = {
  backup: 39 * HOUR,
  "backup-verify": 30 * HOUR,
  "erasure-export": HOUR,
}
const MAX_ORIGIN_RETENTION = 366 * DAY

const require = (condition) => {
  if (!condition) throw new Error("damaged evidence")
}

// Neither follows a link nor waits for the other end of a pipe.
const open = (path) => {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
const hasKeys = (value, keys) =>
  isObject(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key))
const isText = (value) => typeof value === "string" && value !== ""
const isCount = (value) => Number.isInteger(value) && value >= 0
const isInstant = (value, latest) => typeof value === "number" && value >= EPOCH && value <= latest

const readObject = (path) => {
  const descriptor = open(path)
  if (descriptor === undefined) return undefined
  try {
    require(fstatSync(descriptor).isFile())
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let length = 0
    for (;;) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null)
      length += read
      if (read === 0 || length === buffer.length) break
    }
    require(length <= MAX_BYTES)
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    const value = JSON.parse(decoder.decode(buffer.subarray(0, length)))
    require(isObject(value))
    return value
  } finally {
    closeSync(descriptor)
  }
}

export const readJob = (path, job, now) => {
  const record = readObject(path)
  if (record === undefined) return undefined
  const latest = now + CLOCK_TOLERANCE
  // The first attempt writes only its start.
  const ended = Object.keys(record).length > 1
  const valid = Object.hasOwn(record, "valid_until") ? ["valid_until"] : []
  require(
    hasKeys(
      record,
      ended ? ["started_at", "finished_at", "succeeded", "codes", ...valid] : ["started_at"]
    )
  )
  require(isInstant(record.started_at, latest))
  if (!ended) return record
  require(isInstant(record.finished_at, latest))
  require(typeof record.succeeded === "boolean")
  require(
    Array.isArray(record.codes) &&
      record.codes.every((code) => typeof code === "string" && /^[a-z-]+$/.test(code))
  )
  require(!record.succeeded || valid.length > 0)
  if (valid.length > 0) {
    require(isInstant(record.valid_until, record.finished_at + MAX_VALIDITY[job]))
  }
  return record
}

const isContainer = (value) =>
  hasKeys(value, ["id", "service", "status", "exit_code", "restarts", "health"]) &&
  [value.id, value.service, value.status].every(isText) &&
  Number.isInteger(value.exit_code) &&
  isCount(value.restarts) &&
  (value.health === null || isText(value.health))
const isUnit = (value) =>
  hasKeys(value, ["load", "active", "result"]) &&
  Object.values(value).every((item) => item === null || typeof item === "string")
const isDisk = (value) =>
  hasKeys(value, ["target", "percent"]) &&
  isText(value.target) &&
  isCount(value.percent) &&
  value.percent <= 100
const isOrigin = (value, now) =>
  hasKeys(value, ["due_at", "discarded"]) &&
  typeof value.discarded === "boolean" &&
  isInstant(value.due_at, now + MAX_ORIGIN_RETENTION + CLOCK_TOLERANCE)

// A probe that could not run leaves null, which is not damage.
export const readHost = (path, now) => {
  const host = readObject(path)
  if (host === undefined) return undefined
  require(hasKeys(host, ["observed_at", "containers", "units", "disks", "origins"]))
  require(isInstant(host.observed_at, now + CLOCK_TOLERANCE))
  const list = (value, valid) => value === null || (Array.isArray(value) && value.every(valid))
  require(list(host.containers, isContainer))
  require(host.units === null || (isObject(host.units) && Object.values(host.units).every(isUnit)))
  require(list(host.disks, isDisk))
  require(list(host.origins, (origin) => isOrigin(origin, now)))
  return host
}

// Instant of an empty file whose time is the evidence.
export const readMarker = (path, now) => {
  const descriptor = open(path)
  if (descriptor === undefined) return undefined
  try {
    const stats = fstatSync(descriptor)
    require(stats.isFile() && stats.size === 0)
    const instant = stats.mtimeMs / 1000
    require(isInstant(instant, now + CLOCK_TOLERANCE))
    return instant
  } finally {
    closeSync(descriptor)
  }
}
