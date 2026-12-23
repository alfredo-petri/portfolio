import type {} from "vitest"
import type { TestProject } from "vitest/node"

import { provisionDatabaseRoles, testRolePasswords } from "../roles.ts"
import { createTemplateDatabase, dropDatabase, uniqueTestDatabaseName } from "./index.ts"

declare module "vitest" {
  export interface ProvidedContext {
    adminDatabaseUrl: string
    templateDatabase: string
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const adminUrl = process.env.TEST_DATABASE_URL
  if (!adminUrl) {
    throw new Error(
      "TEST_DATABASE_URL is required. Start a disposable server with packages/db/scripts/test-postgres.sh start."
    )
  }
  const template = `${uniqueTestDatabaseName()}_template`
  try {
    await provisionDatabaseRoles(adminUrl, testRolePasswords(adminUrl))
    await createTemplateDatabase(adminUrl, template)
  } catch (error) {
    await dropDatabase(adminUrl, template)
    throw error
  }
  project.provide("adminDatabaseUrl", adminUrl)
  project.provide("templateDatabase", template)
  return async () => {
    await dropDatabase(adminUrl, template)
  }
}
