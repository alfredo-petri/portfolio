const sourceOf = (node) => {
  const source = node?.source ?? node?.argument ?? node?.callee?.object
  return source && typeof source.value === "string" ? source.value : null
}

const matches = (source, patterns) => patterns.some((pattern) => new RegExp(pattern).test(source))

const forbiddenImportRule = (patterns, layer) => ({
  meta: {
    type: "problem",
    docs: { description: `Rejects forbidden imports in ${layer}` },
    schema: [],
    messages: {
      forbidden: `Forbidden import "{{source}}" in ${layer}.`,
    },
  },
  create(context) {
    const check = (source, node) => {
      if (source && matches(source, patterns)) {
        context.report({ node, messageId: "forbidden", data: { source } })
      }
    }
    return {
      ImportDeclaration(node) {
        check(sourceOf(node), node.source ?? node)
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(sourceOf(node), node.source)
      },
      ExportAllDeclaration(node) {
        check(sourceOf(node), node.source)
      },
      ImportExpression(node) {
        check(sourceOf(node), node.source)
      },
      TSImportType(node) {
        if (node.argument?.type === "TSLiteralType") {
          check(node.argument.literal?.value ?? null, node)
        } else {
          check(sourceOf(node), node)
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
})

const DOMAIN_PATTERNS = [
  "^(fastify|@fastify|react|react-dom|next|astro)(/|$)",
  "^(drizzle-orm|pg|pg-boss|better-auth|pino|@opentelemetry|@portfolio/db|@portfolio/telemetry)(/|$)",
]
const USAGE_PATTERNS = ["^drizzle-orm(/|$)", "^pg(/|$)"]
const TABLE_SQL =
  /\b(?:from|into|update|delete\s+from|truncate|join)\s+["'`]?(?:app|auth|pgboss)["'`]?\s*\.\s*["'`]?[a-z_]/i

export const plugin = {
  rules: {
    "no-domain-forbidden-imports": forbiddenImportRule(DOMAIN_PATTERNS, "the domain layer"),
    "no-usage-forbidden-imports": forbiddenImportRule(USAGE_PATTERNS, "routes and handlers"),
    "no-direct-table-access": {
      meta: {
        type: "problem",
        docs: {
          description: "Rejects direct SQL access to app/auth/pgboss tables in routes and handlers",
        },
        schema: [],
        messages: { table: "Direct table access is not allowed in routes or handlers." },
      },
      create(context) {
        const check = (value, node) => {
          if (typeof value === "string" && TABLE_SQL.test(value)) {
            context.report({ node, messageId: "table" })
          }
        }
        return {
          Literal(node) {
            check(node.value, node)
          },
          TemplateElement(node) {
            check(node.value.cooked, node)
          },
        }
      },
    },
  },
}
