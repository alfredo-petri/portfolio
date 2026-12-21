import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/schema/app.ts"],
  out: "./migrations",
  schemaFilter: ["app"],
})
