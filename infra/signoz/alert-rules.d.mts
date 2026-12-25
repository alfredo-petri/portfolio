export type AlertQuery = { query: string; above: number; window: string }
export const MINIMUMS: { slowRequests: number; pages: number; rejections: number }
export const INGESTION_QUERIES: Record<
  "portfolio-worker" | "portfolio-api" | "portfolio-rum-gateway",
  string
>
export const ALERT_QUERIES: Record<
  "http-5xx" | "latency" | "queue-error-delay" | "rum-limits",
  AlertQuery
>
