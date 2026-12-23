import {
  ROOT_CONTEXT,
  SeverityNumber,
  trace,
  TraceFlags,
  type Attributes,
  type Logger,
} from "@opentelemetry/api"
import type { DestinationStream } from "pino"

import { exportedAttributes, exportedName } from "./redaction.ts"

const SEVERITIES: Record<number, { severityNumber: SeverityNumber; severityText: string }> = {
  10: { severityNumber: SeverityNumber.TRACE, severityText: "trace" },
  20: { severityNumber: SeverityNumber.DEBUG, severityText: "debug" },
  30: { severityNumber: SeverityNumber.INFO, severityText: "info" },
  40: { severityNumber: SeverityNumber.WARN, severityText: "warn" },
  50: { severityNumber: SeverityNumber.ERROR, severityText: "error" },
  60: { severityNumber: SeverityNumber.FATAL, severityText: "fatal" },
}

type PinoEntry = Attributes & { level: number; time: number }

const traceContext = ({ trace_id: traceId, span_id: spanId }: PinoEntry) =>
  typeof traceId === "string" && typeof spanId === "string"
    ? trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.NONE })
    : ROOT_CONTEXT

// Exports each Pino line after writing it to its local destination. The message is free text, so it
// stays in the local copy: the exported body is the event name.
export const exportLogs = (local: DestinationStream, logger: Logger): DestinationStream => ({
  write: (line) => {
    local.write(line)
    const entry = JSON.parse(line) as PinoEntry
    const event = exportedName(typeof entry.event === "string" ? entry.event : "")
    logger.emit({
      timestamp: entry.time,
      ...SEVERITIES[entry.level],
      eventName: event,
      body: event,
      attributes: exportedAttributes(entry),
      context: traceContext(entry),
    })
  },
})
