// Reporter of `node --test` that writes one JSON line per event that the suite report needs.
type TestEvent = {
  type: string
  data: {
    name?: string
    file?: string
    nesting?: number
    skip?: string | boolean
    todo?: string | boolean
    expectFailure?: boolean
    duration_ms?: number
    details?: {
      type?: string
      duration_ms?: number
      error?: Error & { failureType?: string }
    }
  }
}

export type NodeResult = {
  file: string
  name: string
  // Names of the parents are not in the event, only how deep the test is.
  nesting: number
  // "test", "suite", or "file" for the total of a file.
  kind: string
  status: "passed" | "failed" | "skipped" | "todo"
  durationMs: number
  message?: string
}

const describeError = (error: Error & { failureType?: string }): string => {
  const cause = error.cause instanceof Error ? error.cause : error
  return cause.stack ?? cause.message
}

export default async function* suiteReporter(source: AsyncIterable<TestEvent>) {
  for await (const { type, data } of source) {
    if (type === "test:summary" && data.file) {
      const total: NodeResult = {
        file: data.file,
        name: data.file,
        nesting: 0,
        kind: "file",
        status: "passed",
        durationMs: data.duration_ms ?? 0,
      }
      yield `${JSON.stringify(total)}\n`
    }
    if (type !== "test:pass" && type !== "test:fail") continue
    const { details } = data
    const expectedFailure = data.expectFailure === true
    // Node 26 represents an empty skip/todo message as an empty string, not as a boolean. Any
    // string (including "") is a skip/todo; only booleans must be true, so false stays a pass.
    const skipped = typeof data.skip === "string" || data.skip === true
    const todo = typeof data.todo === "string" || data.todo === true
    const result: NodeResult = {
      file: data.file ?? "",
      name: data.name ?? "",
      nesting: data.nesting ?? 0,
      kind: details?.type ?? "test",
      status:
        type === "test:fail" || expectedFailure
          ? "failed"
          : todo
            ? "todo"
            : skipped
              ? "skipped"
              : "passed",
      durationMs: details?.duration_ms ?? 0,
      ...(details?.error
        ? { message: describeError(details.error) }
        : expectedFailure
          ? { message: "Node test expectFailure is not a raw pass and is not accepted" }
          : {}),
    }
    yield `${JSON.stringify(result)}\n`
  }
}
