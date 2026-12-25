export type CleanupTask = {
  name: string
  run: () => void | Promise<void>
}

// Runs every cleanup task even when one fails, then rethrows the first failure (or an aggregate).
export const runReleaseCleanup = async (tasks: readonly CleanupTask[]): Promise<void> => {
  const failures: { name: string; error: unknown }[] = []
  for (const task of tasks) {
    try {
      await task.run()
    } catch (error) {
      failures.push({ name: task.name, error })
    }
  }
  if (failures.length === 1) throw failures[0]?.error
  if (failures.length > 1) {
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `cleanup tasks failed: ${failures.map((failure) => failure.name).join(", ")}`
    )
  }
}
