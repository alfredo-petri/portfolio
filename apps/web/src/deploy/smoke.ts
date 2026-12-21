import type { ExpectedHop } from "../i18n/legacy-redirect-chains.ts"

export type Fetcher = (input: URL) => Promise<Response>

export const followHttpChain = async (
  fetcher: Fetcher,
  base: string,
  path: string
): Promise<ExpectedHop[]> => {
  await fetcher(new URL(path, base))
  return []
}

export const deployedVersion = (html: string): string | undefined => (html ? undefined : undefined)
