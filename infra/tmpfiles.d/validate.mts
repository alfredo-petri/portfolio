// Static contract for the versioned tmpfiles.d file (Spec 004, 3.1/8.1, T02/T07/T44).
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
  ["/run/portfolio/signoz-ui", "0750", "10006", "10006"],
] as const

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
  return errors
}
