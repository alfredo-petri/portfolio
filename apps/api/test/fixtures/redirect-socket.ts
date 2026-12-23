import { registerHooks } from "node:module"

const entrypoint = new URL("../../src/server.ts", import.meta.url).href
const replacement = new URL("./socket-config.ts", import.meta.url).href

// Preloaded with --import, so that server.ts runs unchanged against a temporary socket.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    context.parentURL === entrypoint && specifier === "./config.ts"
      ? { url: replacement, shortCircuit: true }
      : nextResolve(specifier, context),
})
