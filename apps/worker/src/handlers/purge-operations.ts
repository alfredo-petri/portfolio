import { purgeExpiredSubmissions } from "@portfolio/contact"
import { createOperationStore } from "@portfolio/db"

import type { WorkerContext } from "../context.ts"

export const createPurgeOperationsHandler = (context: WorkerContext) =>
  purgeExpiredSubmissions({ operations: createOperationStore(context.db), clock: context.clock })
