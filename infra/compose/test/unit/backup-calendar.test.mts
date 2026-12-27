import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  expectedRemoteBackupManifestCount,
  expectedRemoteBackupManifests,
} from "../helpers/backup-calendar.mts"

describe("remote backup manifest calendar (Spec 004, T13/T14)", () => {
  it("counts only the daily manifest on a common day", () => {
    // Saturday, not a Sunday nor the last day of the month.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-26"]), [
      "daily/2026-12-26/backup-manifest.json",
    ])
  })

  it("adds the current ISO week copy on a Sunday", () => {
    // 2026-12-27 is Sunday of ISO week 2026-W52; the previous week has no daily backup.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-27"]), [
      "daily/2026-12-27/backup-manifest.json",
      "weekly/2026-W52/backup-manifest.json",
    ])
  })

  it("adds the current month copy on the last day of the month", () => {
    // Thursday 2026-12-31, last day of December.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-31"]), [
      "daily/2026-12-31/backup-manifest.json",
      "monthly/2026-12/backup-manifest.json",
    ])
  })

  it("adds both the weekly and monthly copies on a Sunday that ends the month", () => {
    // Sunday 2026-05-31 is the last day of May and ends ISO week 2026-W22.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-05-31"]), [
      "daily/2026-05-31/backup-manifest.json",
      "monthly/2026-05/backup-manifest.json",
      "weekly/2026-W22/backup-manifest.json",
    ])
  })

  it("handles a UTC midnight rollover between two successful backups", () => {
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-26", "2026-12-27"]), [
      "daily/2026-12-26/backup-manifest.json",
      "daily/2026-12-27/backup-manifest.json",
      "weekly/2026-W52/backup-manifest.json",
    ])
    assert.equal(
      expectedRemoteBackupManifestCount(["2026-12-26", "2026-12-27"]),
      3,
      "a second daily backup across midnight adds the Sunday weekly copy"
    )
  })

  it("handles a year rollover between the last day of the month and the next day", () => {
    // 2026-12-31 is Thursday of ISO week 2026-W53 and last of December; 2027-01-01 is Friday of
    // the same ISO week, so the month copy already exists and no weekly copy applies.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-31", "2027-01-01"]), [
      "daily/2026-12-31/backup-manifest.json",
      "daily/2027-01-01/backup-manifest.json",
      "monthly/2026-12/backup-manifest.json",
    ])
  })

  it("compensates a missing weekly copy from a previous daily backup in that ISO week", () => {
    // Friday 2026-12-18 is in 2026-W51; Sunday 2026-12-20 had no backup. Monday 2026-12-21
    // compensates 2026-W51 from the Friday daily backup and publishes its own daily set.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-18", "2026-12-21"]), [
      "daily/2026-12-18/backup-manifest.json",
      "daily/2026-12-21/backup-manifest.json",
      "weekly/2026-W51/backup-manifest.json",
    ])
  })

  it("compensates a missing monthly copy from a previous daily backup in that month", () => {
    // Tuesday 2026-12-29 is before the month boundary; Friday 2027-01-01 compensates 2026-12
    // from the December daily backup.
    assert.deepEqual(expectedRemoteBackupManifests(["2026-12-29", "2027-01-01"]), [
      "daily/2026-12-29/backup-manifest.json",
      "daily/2027-01-01/backup-manifest.json",
      "monthly/2026-12/backup-manifest.json",
    ])
  })

  it("keeps a same-day retry idempotent and rejects invalid dates", () => {
    assert.deepEqual(
      expectedRemoteBackupManifests(["2026-12-27", "2026-12-27"]),
      expectedRemoteBackupManifests(["2026-12-27"])
    )
    assert.throws(() => expectedRemoteBackupManifestCount(["2026-02-30"]), /backup day is invalid/)
    assert.throws(() => expectedRemoteBackupManifestCount(["2026-13-01"]), /backup day is invalid/)
    assert.throws(() => expectedRemoteBackupManifestCount(["2026-12-1"]), /backup day is invalid/)
  })
})
