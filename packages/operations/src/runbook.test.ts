import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
import { inspectRunbook, readRunbook } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 120_000

// The guide is what the operator runs during an incident. Every block runs here, in its order, with
// the real bash and stand-ins for Docker and systemd; the calls are compared with the commands of
// this repository. The complete rehearsal with the release images stays manual.
describe("restoration runbook (Spec 004, 8.2)", () => {
  it(
    "only has blocks that run, with the mounts, variables and permissions of each job",
    () => {
      expect(inspectRunbook(guide)).toEqual([])
    },
    TIMEOUT
  )

  // Each kind of mistake that the check must see, made on purpose.
  const mistakes: ReadonlyArray<readonly [string, string, string, RegExp]> = [
    ["a syntax error", "    esac\n  done\n  dk run", "    esac\n  dk run", /exit \d/],
    [
      "an undefined variable",
      '"$R2_NET" "$OPS_IMAGE" r2 ""',
      '"$R2" "$OPS_IMAGE" r2 ""',
      /unbound/,
    ],
    [
      "an unknown placeholder",
      "stage load --confirm <código>",
      "stage load --confirm <senha>",
      /unknown placeholder/,
    ],
    ["a writable input", "dst=/restore/$name,readonly", "dst=/restore/$name", /mounts .*backup:rw/],
    [
      "a mount that the job does not read",
      '"state backup config identity.txt',
      '"state backup hold config identity.txt',
      /mounts .*hold:ro/,
    ],
    [
      "a mount that is missing",
      "backup config erasures hold rejected identity.txt",
      "backup config erasures hold identity.txt",
      /instead of .*rejected:ro/,
    ],
    [
      "a secret of another job",
      'job "$R2_NET" "$OPS_IMAGE" r2 "" dist',
      'job "$R2_NET" "$OPS_IMAGE" "r2 target" "" dist',
      /DATABASE_URL is not for this job/,
    ],
    [
      "a variable that is missing",
      "PORTFOLIO_EXPECTED_MIGRATIONS_HASH=",
      "PORTFOLIO_EXPECTED_HASH=",
      /PORTFOLIO_EXPECTED_MIGRATIONS_HASH is missing/,
    ],
    [
      "a key that the signer needs",
      "(AGE_RECIPIENT|SIGNING_PRIVATE_KEY",
      "(SIGNING_PRIVATE_KEY",
      /PORTFOLIO_AGE_RECIPIENT is missing/,
    ],
    [
      "a command that does not exist",
      "dist/cli/fetch-backup.js --list",
      "dist/cli/download.js --list",
      /there is no such command/,
    ],
    [
      "an option that does not exist",
      "stage merge --dry-run",
      "stage merge --simulate",
      /no option --simulate/,
    ],
    [
      "a command that no block runs",
      "origin recover --",
      "origin discard --",
      /no block runs isolated-origin recover/,
    ],
    [
      "a job that may use the swap",
      '--memory-swap "$MEMORY"',
      "--memory-swap -1",
      /may use the swap/,
    ],
    [
      "a job with more capabilities",
      "--cap-drop ALL --security-opt no-new-privileges:true \\\n    --memory",
      "--cap-drop ALL --cap-add SYS_ADMIN --security-opt no-new-privileges:true \\\n    --memory",
      /capabilities: SYS_ADMIN/,
    ],
    [
      "an origin that is writable before its discard",
      '[ "$verb" != discard ] || access=rw',
      "access=rw",
      /\/origin:rw/,
    ],
    [
      "the wrong network",
      'job none "$OPS_IMAGE" restore',
      'job bridge "$OPS_IMAGE" restore',
      /network bridge/,
    ],
    [
      "a service that does not exist",
      "for name in api-a api-b worker",
      "for name in api-a api-b jobs",
      /no service jobs/,
    ],
    [
      "a unit that does not exist",
      "systemctl mask portfolio.service",
      "systemctl mask portfolio-stack.service",
      /no unit portfolio-stack\.service/,
    ],
    [
      "a volume that does not exist",
      "OLD=portfolio_postgres-data",
      "OLD=portfolio_pgdata",
      /no volume pgdata/,
    ],
  ]
  it.each(mistakes)(
    "sees %s",
    (_name, from, to, problem) => {
      expect(
        guide.split(from).length,
        "the mistake no longer applies to the guide"
      ).toBeGreaterThan(1)
      const found = inspectRunbook(guide.replaceAll(from, to))
      expect(found.join("\n")).toMatch(problem)
    },
    TIMEOUT
  )

  it("shows documents that the commands accept", () => {
    const { json, text } = readRunbook(guide)
    const filled = (value: string): unknown =>
      JSON.parse(
        value
          .replaceAll("<64 hexadecimais>", "a".repeat(64))
          .replaceAll("<bytes>", "1")
          .replaceAll("<id do passo 3>", "20261225T120000Z-id")
          .replaceAll(/<(instante[^>]*)>/g, "2026-12-25T11:00:00Z")
          .replaceAll("<key do passo 2>", "20261225T120000000Z-key")
      ) as unknown
    expect(json).toHaveLength(4)
    expect(configInventorySchema.safeParse(filled(json[0]!)).success).toBe(true)
    const authorization = filled(json[1]!) as { source: object }
    expect(restorationAuthorizationSchema.safeParse(authorization).success).toBe(true)
    expect(Object.keys(filled(json[2]!) as object)).toEqual(["email", "name", "organizationName"])
    expect(discardConfirmationSchema.safeParse(filled(json[3]!)).success).toBe(true)
    const fragments = [...text.matchAll(/`("(?:source|incident|acceptUncovered)": \{.*?\})`/g)]
    expect(fragments).toHaveLength(3)
    for (const [, fragment] of fragments) {
      const change = filled(`{${fragment}}`) as Record<string, object>
      const document = change.acceptUncovered
        ? { ...authorization, source: { ...authorization.source, ...change } }
        : { ...authorization, ...change }
      expect(restorationAuthorizationSchema.safeParse(document).error, fragment).toBeUndefined()
    }
  })
})
