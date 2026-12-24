import type {} from "vitest"

declare module "vitest" {
  export interface ProvidedContext {
    adminDatabaseUrl: string
    templateDatabase: string
  }
}
