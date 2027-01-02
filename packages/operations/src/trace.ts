import { channel } from "node:diagnostics_channel"

// Start and end of the long stages (PostgreSQL tools, migrations, merge). Nobody listens in
// production; the integration tests do, to tell where a test that timed out was waiting. Only fixed
// names and times are published, never arguments, addresses or data.
export const STAGE_CHANNEL = "portfolio:operations:stage"
export type StageEvent = { id: number; stage: string; event: "start" | "ok" | "failed"; at: number }

const stages = channel(STAGE_CHANNEL)
let lastId = 0

export const traceStage = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
  const id = ++lastId
  const publish = (event: StageEvent["event"]): void =>
    stages.publish({ id, stage, event, at: Date.now() } satisfies StageEvent)
  publish("start")
  try {
    const result = await work()
    publish("ok")
    return result
  } catch (error) {
    publish("failed")
    throw error
  }
}
