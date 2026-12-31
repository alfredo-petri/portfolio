import type { Rf2Sample, ScriptBytes } from "./samples.ts"

/** Every body that a sample tells, in whatever part of it: a file, code of the page or a data block. */
export const bodiesIn = ({
  external,
  inline,
  documents,
  inert,
}: Pick<Rf2Sample, "external" | "inline" | "documents" | "inert">): readonly ScriptBytes[] => [
  ...external,
  ...inline,
  ...documents.flatMap(({ added }) => added),
  ...inert,
]

/**
 * The digests that have more than one pair of sizes, with how many. The same bytes always have the same length,
 * and the same compressor gives them the same size. Another compressor may not, so measurements that differ here
 * have to be made again together, and there is no exception for a job that ran again alone.
 */
export const conflictsOf = (bodies: readonly ScriptBytes[]): ReadonlyMap<string, number> => {
  const pairs = new Map<string, Set<string>>()
  for (const { bytes, gzip, sha256 } of bodies) {
    pairs.set(sha256, (pairs.get(sha256) ?? new Set()).add(`${bytes} ${gzip}`))
  }
  return new Map([...pairs].flatMap(([digest, { size }]) => (size > 1 ? [[digest, size]] : [])))
}
