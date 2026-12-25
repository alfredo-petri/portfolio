// Finds literal secrets and host variables in any text of the production Compose file. The findings
// name the key and never carry the value, because they reach the log of the CI.

const SECRET_NAME =
  /pass(?:word|wd|phrase)|secret|token|credential|(?:private|api|access|signing)[_-]?key|(?:^|[_-])(?:pass|pwd)$/i
// Secrets by what they give access to, although their names do not say so.
const SECRET_URL_NAME = /(?:database|heartbeat|webhook)\w*_url$/i
// An option of PostgreSQL, and names that hold a path instead of the secret.
const PUBLIC_NAME = /^password_encryption$|_(?:file|path)$/i

const SECRET_VALUES: [name: string, pattern: RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----|AGE-SECRET-KEY-1/],
  ["access token", /\b(?:gh[pousr]_|github_pat_)\w{20}|\bAKIA[0-9A-Z]{16}\b/],
  ["authorization header", /\b(?:Bearer|Basic)\s+[\w.~+/-]{6}/],
  ["heartbeat URL", /https?:\/\/(?:hc-ping\.com\/|[^\s"'`]*\/ping\/[\w-]{8})/i],
]

const isSecretName = (name: string): boolean =>
  (SECRET_NAME.test(name) && !PUBLIC_NAME.test(name)) || SECRET_URL_NAME.test(name)

// Stands for a value that comes from a variable, of the host (`${X}`) or of the container (`$${X}`).
const REFERENCE = "\uE000"
const isReference = (text: string): boolean => /^["']?\uE000*["']?$/.test(text)

// The text of a default is as literal as any other, so it takes the place of its reference.
const withoutReferences = (text: string): string =>
  text.replace(
    /\$\$?(?:\{(\w+)(?::?([-+?])([^{}]*))?\}|[A-Za-z_]\w*)/g,
    (_match, name: string, operator: string | undefined, word: string | undefined) =>
      word && operator !== "?" ? `${name}=${word}` : REFERENCE
  )

// Names of the literal secrets in a text, which may be a command, a script, JSON or a line of YAML.
export const literalSecrets = (text: string): string[] => {
  const found = new Set<string>()
  const plain = withoutReferences(text)
  // NAME=value, NAME: value and "name": "value".
  for (const [, name = "", value = ""] of plain.matchAll(
    /([A-Za-z_][\w.-]*)(?=["'\]]*\s*[:=]+>?\s*["'`]?([^\s"'`,;&})]+))/g
  )) {
    if (isSecretName(name) && !isReference(value)) found.add(name)
  }
  // --name value
  for (const [, name = "", value = ""] of plain.matchAll(
    /(?<![\w-])--?([A-Za-z][\w.-]*)(?=\s+["'`]?([^\s"'`-][^\s"'`]*))/g
  )) {
    if (isSecretName(name) && !isReference(value)) found.add(name)
  }
  for (const [, login = ""] of plain.matchAll(/[a-z][\w+.-]*:\/\/([^\s/"'`@]*)@/gi)) {
    if (login.replaceAll(REFERENCE, "").replace(":", "") !== "") found.add("URL credential")
  }
  for (const [name, pattern] of SECRET_VALUES) if (pattern.test(plain)) found.add(name)
  return [...found]
}

// Host variables that Compose would write into a text. `$$` is an escaped dollar.
export const hostVariables = (text: string): string[] =>
  [...text.matchAll(/(?<!\$)(?:\$\$)*\$\{?([A-Za-z_]\w*)/g)].map(([, name = ""]) => name)

export type ComposeText = { path: string[]; text: string; secrets: string[] }

// Every text of a rendered object with its path. The items of a list are read together, because a
// command may pass the name and the value apart. A key counts as text too: Compose turns the item
// "${X}=1" of a list into the key "${X}".
export const composeTexts = (value: unknown, path: string[] = []): ComposeText[] => {
  if (value === null || value === undefined) return []
  if (Array.isArray(value)) {
    const items = value.filter((item) => typeof item !== "object")
    const text = items.join(" ")
    return [
      ...(items.length > 0 ? [{ path, text, secrets: literalSecrets(text) }] : []),
      ...value.flatMap((item, index) =>
        typeof item === "object" ? composeTexts(item, [...path, String(index)]) : []
      ),
    ]
  }
  if (typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => [
      { path: [...path, "key"], text: key, secrets: literalSecrets(key) },
      ...composeTexts(item, [...path, key]),
    ])
  }
  const text = String(value)
  const key = path.at(-1) ?? ""
  const secrets = new Set(literalSecrets(text))
  if (isSecretName(key) && !isReference(withoutReferences(text))) secrets.add(key)
  return [{ path, text, secrets: [...secrets] }]
}
