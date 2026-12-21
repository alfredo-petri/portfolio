import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/schema/app.ts"],
  // DRIZZLE_OUT lets the migration check generate into a temporary copy.
  out: process.env.DRIZZLE_OUT ?? "./migrations",
  schemaFilter: ["app"],
})
