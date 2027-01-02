// Static contract for the versioned tmpfiles.d file (Spec 004, 3.1/8.1, T02/T07/T44).
import { posix } from "node:path"

export const REQUIRED_TMPFILES_DIRECTORIES = [
  ["/run/portfolio", "0755", "root", "root"],
  ["/run/portfolio/web", "0750", "10001", "10001"],
  ["/run/portfolio/api", "0750", "10002", "10002"],
  ["/run/portfolio/rum", "0750", "10004", "10004"],
  ["/run/portfolio/log", "0750", "www-data", "www-data"],
  ["/var/log/portfolio", "0750", "www-data", "www-data"],
  ["/var/lib/portfolio", "0755", "root", "root"],
  ["/var/lib/portfolio/backups", "0700", "10005", "10005"],
  ["/var/lib/portfolio/erasures", "0700", "10005", "10005"],
  ["/var/lib/portfolio/evidence", "0755", "root", "root"],
  ["/run/portfolio/evidence", "0755", "root", "root"],
  ["/var/lib/portfolio/origins", "0700", "root", "root"],
  ["/var/lib/portfolio/restoration", "0700", "root", "root"],
  ["/var/lib/portfolio/start-guard", "0700", "root", "root"],
  ["/run/portfolio/signoz-ui", "0750", "10006", "10006"],
] as const

// Without this record, a start in doubt would be repeated (Spec 004, 8.5, B2).
const RECORD = "/var/lib/portfolio/start-guard"

// Whether a line may clean, make again or change the record, or a directory that it is in. Only the
// creation of a directory that is missing does not, and nobody else may write in one of them: who can
// write in a parent can change what is in it.
const changesRecord = (line: string): boolean => {
  const [type, path = "", mode, user, group, age = "-"] = line.split(/\s+/)
  const plain = /^[\w./-]*/.exec(path)?.[0] ?? ""
  const known = posix.normalize(plain)
  if (plain !== path) {
    // A pattern, a specifier, a quote or an escape: what comes after it may be anything.
    return (
      plain === "" ||
      path.includes("..") ||
      RECORD.startsWith(known) ||
      known.startsWith(`${RECORD}/`)
    )
  }
  const place = known.length > 1 && known.endsWith("/") ? known.slice(0, -1) : known
  const creates = (own: string): boolean =>
    type === "d" && age === "-" && [mode, user, group].join(" ") === own
  if (place === RECORD) return !creates("0700 root root")
  if (place.startsWith(`${RECORD}/`)) return true
  return RECORD.startsWith(place === "/" ? place : `${place}/`) && !creates("0755 root root")
}

export const tmpfilesSourceErrors = (source: string): string[] => {
  const errors: string[] = []
  const directives = new Set(
    source
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("d "))
  )
  for (const [path, mode, user, group] of REQUIRED_TMPFILES_DIRECTORIES) {
    const expected = `d ${path} ${mode} ${user} ${group} -`
    if (!directives.has(expected)) {
      errors.push(`tmpfiles.d must declare: ${expected}`)
    }
  }
  for (const line of source.split("\n").map((text) => text.trim())) {
    if (line !== "" && !line.startsWith("#") && changesRecord(line)) {
      errors.push(`tmpfiles.d must not clean or change ${RECORD}: ${line}`)
    }
  }
  return errors
}
