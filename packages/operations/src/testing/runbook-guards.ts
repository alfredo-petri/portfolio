// What the text of the restoration runbook alone proves. runbook.test.ts applies these guards to the
// guide, and the classes of the mutants (runbook-mutants.ts) to each wrong version of it.

// Lines as the shell reads them: without comments and with the continuations joined.
export const statementsOf = (block: string): string[] =>
  block
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "")

// Inside && or ||, bash ignores set -e: a function that only prints the refusal would go on.
export const refusalsThatGoOn = (script: string): string[] => {
  const lines = statementsOf(script)
  const goesOn: string[] = []
  let depth: string | null = null
  lines.forEach((line, at) => {
    if (/^\w+\(\) \{/.test(line)) depth = line
    if (depth !== null && line.includes('refuse "')) {
      const isLast = /^(?:\}|\s+(?:esac|fi))$/.test(lines[at + 1] ?? "")
      const leaves = /(?:\|\| return [12]|; return [12];? \}?|;;)(?: ;;)?$/.test(line)
      if (!isLast && !leaves && !/^\s+return(?: [12])?$/.test(lines[at + 1]!))
        goesOn.push(line.trim())
    }
    if (line === "}" || (/^\w+\(\) \{/.test(line) && line.endsWith("}"))) depth = null
  })
  return goesOn
}

// A variable that leaks only matters when two functions happen to use the same name, one inside the
// other. In capitals are the values of the script, and what after_switch answers.
export const variablesOf = (script: string): { set: string[]; leaked: string[] } => {
  const leaked: string[] = []
  const set = new Set<string>()
  let name = ""
  let declared = new Set<string>()
  for (const line of statementsOf(script)) {
    const start = /^(\w+)\(\) \{/.exec(line)
    if (start) {
      name = start[1]!
      declared = new Set()
    }
    const local = /^\s+local (.+)$/.exec(line)?.[1]
    for (const word of local?.split(" ") ?? []) declared.add(word.split("=")[0]!)
    const assigned = [
      ...line.matchAll(/(?:^|[;({!]|&&|\|\||\bthen|\bdo)\s*([a-z_]+)=/g),
      ...line.matchAll(/\bfor \(?\(?(\w+)/g),
    ].map(([, variable]) => variable!)
    for (const variable of name === "" || local !== undefined ? [] : assigned) {
      set.add(variable)
      if (!declared.has(variable)) leaked.push(`${name}: ${variable}`)
    }
    if (line === "}" || (start && line.endsWith("}"))) name = ""
  }
  return { set: [...set], leaked }
}

// What each guard finds wrong in a script; nothing when it accepts it.
export type Guards = Readonly<Record<string, (script: string) => string[]>>
export const GUARDS: Guards = {
  refusals: refusalsThatGoOn,
  variables: (script) => variablesOf(script).leaked,
}
export const rejectionsOf = (script: string, guards: Guards = GUARDS): string[] =>
  Object.keys(guards).filter((name) => guards[name]!(script).length > 0)
