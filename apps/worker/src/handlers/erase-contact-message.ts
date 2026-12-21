import type { WorkerContext } from "../context.ts"

export const createEraseHandler =
  (_context: WorkerContext) =>
  async (_job: unknown): Promise<unknown> => {
    throw new Error("erase handler not implemented")
  }
