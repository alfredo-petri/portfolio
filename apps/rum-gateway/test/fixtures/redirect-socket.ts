import { registerHooks } from "node:module"

const entrypoint = new URL("../../src/main.ts", import.meta.url).href
const configReplacement = new URL("./socket-config.ts", import.meta.url).href
const processEntrypoint = new URL("../../src/process.ts", import.meta.url).href
const listenReplacement = new URL("./listen.ts", import.meta.url).href

// Preloaded with --import, so that main.ts runs unchanged against a temporary socket.
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (context.parentURL === entrypoint && specifier === "./config.ts") {
      return { url: configReplacement, shortCircuit: true }
    }
    if (
      context.parentURL === processEntrypoint &&
      specifier === "@portfolio/unix-socket" &&
      process.env.TEST_RUM_LISTEN_MARKER
    ) {
      return { url: listenReplacement, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
