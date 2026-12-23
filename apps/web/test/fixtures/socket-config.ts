import { loadWebConfig as loadRealConfig, type WebConfig } from "../../src/server/config.ts"

// The real rules run first and accept only /run/portfolio; the test then listens on its own path.
export const loadWebConfig = (env: NodeJS.ProcessEnv): WebConfig => {
  const config = loadRealConfig(env)
  const path = env.TEST_WEB_SOCKET
  if (!path) throw new Error("The test needs a socket")
  return { ...config, listen: { kind: "socket", path } }
}
