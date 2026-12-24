import { readFileSync } from "node:fs"

import { createLocalErasureDestination } from "../erasure-destination.ts"
import { restoreIsolatedDatabase } from "../restoration.ts"

type Fixture = {
  now: string
  bundle: {
    backupDirectory: string
    signingPublicKeys: Record<string, string>
    ageIdentity: string
    config: {
      directory: string
      inventory: {
        activeVersion: number
        minimumVersion: number
        packages: Record<string, { sha256: string; size: string }>
      }
    }
    erasureSources: { kind: "erasures" | "hold"; directory: string }[]
    maxCoverageGapMs: number
    source: { kind: "total-loss"; lossAt: string }
    authorization: {
      ownerConfirmation: {
        kind: "restoration"
        owner: string
        backupId: string
        confirmedAt: string
      }
      window: { from: string; to: string }
    }
  }
  target: {
    connectionString: string
    expectedMigrationsHash: string
    pgRestoreBinary: string
    tempRoot: string
  }
}

const fixture = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Fixture
try {
  await restoreIsolatedDatabase({
    bundle: {
      ...fixture.bundle,
      clock: { now: async () => new Date(fixture.now) },
      erasureSources: fixture.bundle.erasureSources.map((source) => ({
        kind: source.kind,
        destination: createLocalErasureDestination(source.directory),
      })),
      source: { kind: "total-loss", lossAt: new Date(fixture.bundle.source.lossAt) },
    },
    incident: { confirmed: true, evidence: "GitHub OAuth grant revoked (204)" },
    target: {
      ...fixture.target,
      migrate: async () => {
        throw new Error("unexpected migration")
      },
      bootstrapOwner: async () => {
        throw new Error("unexpected owner bootstrap")
      },
    },
  })
  process.stdout.write("restore completed\n")
} catch (error) {
  if (process.exitCode === undefined) {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  }
}
