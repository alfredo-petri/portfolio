import { loadApiConfig as loadRealConfig, type ApiConfig } from "../../src/config.ts"

// The real rules run first and accept only /run/portfolio; the test then listens on its own path.
export const loadApiConfig = (env: NodeJS.ProcessEnv): ApiConfig => {
  const config = loadRealConfig(env)
  const path = env.TEST_API_SOCKET
  if (config.listen.kind !== "socket" || !path) throw new Error("The test needs a socket")
  return { ...config, listen: { kind: "socket", path } }
}
