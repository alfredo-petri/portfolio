import { dirname, isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import parser from "@typescript-eslint/parser"

import { plugin } from "../../tools/eslint/boundaries.mjs"

const ALLOWED_WORKSPACE = new Set([
  "@portfolio/runtime-config",
  "@portfolio/telemetry",
  "@portfolio/unix-socket",
])
const PACKAGES_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../packages")
const ALLOWED_PACKAGE_DIRECTORIES = new Set(["runtime-config", "telemetry", "unix-socket"])
const FORBIDDEN_EXTERNAL =
  /^(?:@fastify\/|@opentelemetry\/|astro(?:\/|$)|better-auth(?:\/|$)|drizzle-orm(?:\/|$)|fastify(?:\/|$)|next(?:\/|$)|pg(?:-boss)?(?:\/|$)|pino(?:\/|$)|react(?:-dom)?(?:\/|$))/

const isForbidden = (source) => {
  if (source.startsWith("@portfolio/")) return !ALLOWED_WORKSPACE.has(source)
  return FORBIDDEN_EXTERNAL.test(source)
}

const isForbiddenRelative = (source, filename) => {
  if (!source.startsWith(".") && !isAbsolute(source)) return false
  if (!filename) return false
  const resolved = resolve(dirname(filename), source)
  const rel = relative(PACKAGES_ROOT, resolved)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false
  const packageDirectory = rel.split(/[\\/]/)[0]
  return !ALLOWED_PACKAGE_DIRECTORIES.has(packageDirectory)
}

const noGatewayForbiddenImports = {
  meta: {
    type: "problem",
    docs: { description: "Rejects imports outside the gateway runtime boundary" },
    schema: [
      {
        type: "object",
        properties: {
          allow: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      forbidden: 'Forbidden import "{{source}}" in the RUM gateway.',
    },
  },
  create(context) {
    const allowedSources = new Set(context.options[0]?.allow ?? [])
    const check = (source, node) => {
      if (typeof source !== "string" || allowedSources.has(source)) return
      if (isForbidden(source) || isForbiddenRelative(source, context.filename)) {
        context.report({ node, messageId: "forbidden", data: { source } })
      }
    }
    return {
      ImportDeclaration(node) {
        check(node.source?.value, node.source ?? node)
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node.source.value, node.source)
      },
      ExportAllDeclaration(node) {
        check(node.source?.value, node.source ?? node)
      },
      ImportExpression(node) {
        if (node.source && typeof node.source.value === "string") {
          check(node.source.value, node.source)
        }
      },
      TSImportType(node) {
        if (
          node.argument?.type === "TSLiteralType" &&
          typeof node.argument.literal?.value === "string"
        ) {
          check(node.argument.literal.value, node)
        }
      },
      CallExpression(node) {
        if (
          node.callee?.type === "Identifier" &&
          node.callee.name === "require" &&
          node.arguments?.[0]?.type === "Literal" &&
          typeof node.arguments[0].value === "string"
        ) {
          check(node.arguments[0].value, node.arguments[0])
        }
      },
    }
  },
}

// The gateway is a public entry; it may use the common runtime, telemetry and socket packages
// but never the domain, database, API, worker, web or their infrastructure dependencies.
export default [
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    plugins: {
      portfolio: {
        rules: {
          ...plugin.rules,
          "no-gateway-forbidden-imports": noGatewayForbiddenImports,
        },
      },
    },
    rules: {
      "portfolio/no-gateway-forbidden-imports": "error",
      "portfolio/no-direct-table-access": "error",
    },
  },
  {
    files: ["src/**/*.test.ts", "src/testing/**/*.ts"],
    rules: {
      "portfolio/no-gateway-forbidden-imports": [
        "error",
        { allow: ["@opentelemetry/sdk-metrics"] },
      ],
    },
  },
]
