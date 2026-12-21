/**
 * Declared redirect chains from spec 002 (contract, written by hand). The unit test checks them
 * against the generated Vercel configuration and `smoke:redirects` checks them over HTTP.
 */
export interface ExpectedHop {
  readonly status: number
  readonly location: string
}

const TEMPORARY = 307
const PERMANENT = 308

const hop = (location: string, status = TEMPORARY): ExpectedHop => ({ status, location })

export const EXPECTED_CHAINS: ReadonlyArray<readonly [string, readonly ExpectedHop[]]> = [
  ["/en", [hop("/")]],
  ["/en/", [hop("/")]],
  ["/en/x", [hop("/x")]],
  ["/en/x/", [hop("/x")]],
  ["/pt-BR", [hop("/pt-br")]],
  ["/pt-BR/", [hop("/pt-br")]],
  ["/pt-BR/x", [hop("/pt-br/x")]],
  ["/pt-BR/x/", [hop("/pt-br/x")]],
  ["/pt-BR/a/b/", [hop("/pt-br/a/b")]],
  ["/pt-BR?ref=cv", [hop("/pt-br?ref=cv")]],
  ["/pt-br/", [hop("/pt-br", PERMANENT)]],
  ["/x/", [hop("/x", PERMANENT)]],
  ["/", []],
  ["/pt-br", []],
  ["/PT-BR", []],
  ["/en/pt-BR", [hop("/pt-BR"), hop("/pt-br")]],
  ["/en/pt-BR/", [hop("/pt-BR"), hop("/pt-br")]],
  ["/en/en", [hop("/en"), hop("/")]],
  ["/en/en/", [hop("/en"), hop("/")]],
]
