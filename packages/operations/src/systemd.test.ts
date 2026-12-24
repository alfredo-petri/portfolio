import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

describe("versioned local backup retention timer (Spec 004, 8.1)", () => {
  it("ships a private one-shot service and a persistent timer running the packaged prune CLI", () => {
    const service = readFileSync(
      fileURLToPath(
        new URL("../../../infra/systemd/portfolio-local-backup-retention.service", import.meta.url)
      ),
      "utf8"
    )
    const timer = readFileSync(
      fileURLToPath(
        new URL("../../../infra/systemd/portfolio-local-backup-retention.timer", import.meta.url)
      ),
      "utf8"
    )
    expect(service).toContain("Type=oneshot")
    expect(service).toContain("WorkingDirectory=/opt/portfolio/operations")
    expect(service).toContain(
      "ExecStart=/usr/bin/env node /opt/portfolio/operations/dist/cli/prune-local-backups.js"
    )
    expect(service).not.toContain("pnpm")
    expect(service).not.toContain("src/cli")
    expect(service).toContain("UMask=0077")
    expect(service).toContain("EnvironmentFile=/etc/portfolio/local-backup-retention.env")
    expect(service).not.toMatch(/PORTFOLIO_SIGNING_PRIVATE_KEY=/)
    expect(timer).toContain("OnCalendar=*-*-* 03:30:00 UTC")
    expect(timer).toContain("Persistent=true")
    expect(timer).toContain("Unit=portfolio-local-backup-retention.service")
    expect(timer).toContain("WantedBy=timers.target")
  })
})
