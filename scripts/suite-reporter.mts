// Reporter of `node --test` that writes one JSON line per event that the suite report needs.
type TestEvent = {
  type: string
  data: {
    name?: string
    file?: string
    entryFile?: string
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
    // Node 26 emits a synthetic test:pass named like the file when a file registers no test.
    // Real test events always carry entryFile; the synthetic marker does not, so it must never
    // become a test outcome or close another file's entry.
    if (type === "test:pass" && data.entryFile === undefined) continue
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
    // A file that fails while loading has no entryFile either and Node emits no per-file summary.
    // Keep the failure but close its entry here so it cannot be attributed to the next file.
    if (type === "test:fail" && data.entryFile === undefined && data.file) {
      yield `${JSON.stringify({
        file: data.file,
        name: data.file,
        nesting: 0,
        kind: "file",
        status: "failed",
        durationMs: 0,
      })}\n`
    }
  }
}
