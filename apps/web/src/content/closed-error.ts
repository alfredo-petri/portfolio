/**
 * An error for the build, which prints the stack of whatever stops it, with the folders of the machine. The
 * message says all that there is to say, so there is no stack.
 */
export const closedError = (message: string): Error => {
  const error = new Error(message)
  error.stack = ""
  return error
}

/** Stops the pages when the last check found files that are not the ones of the configuration. */
export const assertUnchanged = (what: string, different: readonly string[]): void => {
  if (different.length === 0) return
  const names = different.map((name) => `${name}.json`).join(", ")
  throw closedError(`The pages were built from other ${what}: ${names}`)
}
