import { registerHooks } from "node:module"

const entrypoint = new URL("../../src/server/main.ts", import.meta.url).href
const configReplacement = new URL("./socket-config.ts", import.meta.url).href
const processEntrypoint = new URL("../../src/server/process.ts", import.meta.url).href
const listenReplacement = new URL("./listen.ts", import.meta.url).href
const urlReplacement = new URL("./url.ts", import.meta.url).href
const delayedEntryReplacement = new URL("./delayed-entry.ts", import.meta.url).href

// Preloaded with --import, so that main.ts runs unchanged against a temporary socket and an
// optional delayed socket bind while exercising startup signals.
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (context.parentURL === entrypoint && specifier === "./config.ts") {
      return { url: configReplacement, shortCircuit: true }
    }
    if (
      context.parentURL === entrypoint &&
      specifier === "node:url" &&
      process.env.TEST_WEB_SERVER_DIR
    ) {
      return { url: urlReplacement, shortCircuit: true }
    }
    if (
      context.parentURL === entrypoint &&
      process.env.TEST_WEB_ENTRY_URL &&
      specifier.endsWith("/dist/server/entry.mjs")
    ) {
      return {
        url: process.env.TEST_WEB_ENTRY_MARKER
          ? delayedEntryReplacement
          : process.env.TEST_WEB_ENTRY_URL,
        shortCircuit: true,
      }
    }
    if (
      context.parentURL === processEntrypoint &&
      specifier === "@portfolio/unix-socket" &&
      process.env.TEST_WEB_LISTEN_MARKER
    ) {
      return { url: listenReplacement, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
