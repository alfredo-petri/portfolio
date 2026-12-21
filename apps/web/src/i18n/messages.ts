import en from "./messages/en.json"
import ptBR from "./messages/pt-BR.json"
import type { Locale } from "./routes"

export type Messages = typeof en

type MessageKeyOf<T> = {
  [K in keyof T & string]: T[K] extends string ? K : `${K}.${MessageKeyOf<T[K]>}`
}[keyof T & string]

export type MessageKey = MessageKeyOf<Messages>

/** English defines the catalog shape; Portuguese must satisfy it at type-check time. */
export const MESSAGES: Record<Locale, Messages> = { en, "pt-BR": ptBR }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

export const t = (locale: Locale, key: MessageKey): string => {
  let value: unknown = MESSAGES[locale]
  for (const segment of key.split(".")) {
    value = isRecord(value) ? value[segment] : undefined
  }
  if (typeof value !== "string") throw new Error(`Missing message ${locale}:${key}`)
  return value
}
