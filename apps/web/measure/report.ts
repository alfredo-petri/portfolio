import type { Text } from "./evidence.ts"
import { addedIn, type Bases, gzipTotal } from "./judge.ts"
import type { Plan } from "./plan.ts"
import { RF2_BUDGETS, type Rf1Sample, type Rf2Sample, type RumProof } from "./samples.ts"
import { type CategoryScore, exactOf } from "./scores.ts"

export interface Measurement {
  /** What was measured and where, without the name or the address of the machine. */
  readonly context: Readonly<Record<string, Text>>
  readonly plan: Plan
  readonly bases: Bases
  readonly rf1: readonly Rf1Sample[]
  readonly rf2: readonly Rf2Sample[]
  readonly rum: readonly RumProof[]
  readonly problems: readonly string[]
}

const shown = (text: Text): string => (typeof text === "string" ? text : "not a known one")

const table = (head: readonly string[], rows: readonly (readonly unknown[])[]): string =>
  [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n")

/** The average that is judged, and the one that Lighthouse shows. */
const bothOf = (value: CategoryScore | null): readonly unknown[] =>
  value ? [exactOf(value), value.score] : ["not measured", "not measured"]

/** The text for the pull request: every sample as it was read, also the ones that failed. */
export const reportOf = ({ context, plan, rf1, rf2, rum, problems }: Measurement): string => {
  const routeOf = new Map(plan.rf2.map(({ id, route }) => [id, route]))
  const budgetOf = (id: string) => {
    const route = routeOf.get(id)
    return route ? RF2_BUDGETS[route] : "not planned"
  }
  return [
    `# Lighthouse and JavaScript: ${problems.length === 0 ? "approved" : "refused"}`,
    ...(problems.length === 0 ? [] : [problems.map((problem) => `- ${problem}`).join("\n")]),
    table(
      ["Context", ""],
      Object.entries(context).map(([name, text]) => [name, shown(text)])
    ),
    `## RF1: ${rf1.length} samples`,
    table(
      ["Page", "Run", "Performance", "In Lighthouse", "Accessibility", "In Lighthouse", "CLS"],
      rf1.map(({ id, run, performance, accessibility, cls }) => [
        id,
        run,
        ...bothOf(performance),
        ...bothOf(accessibility),
        cls ?? "not measured",
      ])
    ),
    `## RF2: ${rf2.length} samples`,
    table(
      ["Page", "Files", "Inline", "Added", "Data blocks", "gzip", "Budget"],
      rf2.map((sample) => [
        sample.id,
        sample.external.length,
        sample.inline.length,
        addedIn(sample).length,
        sample.inert.length,
        gzipTotal(sample),
        budgetOf(sample.id),
      ])
    ),
    `## RUM: ${rum.length} proofs`,
    table(
      ["Page", "Profile", "Theme", "Sent", "Refused", "Build", "Route"],
      rum.map(({ id, profile, theme, sent, refused, build, route }) => [
        id,
        shown(profile),
        shown(theme),
        sent,
        refused,
        shown(build),
        shown(route),
      ])
    ),
    "## Pages without a measurement",
    plan.absences.length === 0
      ? "None: every delivered page is in both languages on every surface."
      : table(
          ["Surface", "Page", "Language", "Reason"],
          plan.absences.map(({ surface, route, locale, reason }) => [
            surface,
            route,
            locale,
            reason,
          ])
        ),
    "",
  ].join("\n\n")
}
