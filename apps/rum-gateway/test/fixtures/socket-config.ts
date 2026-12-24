import { loadGatewayConfig as loadRealConfig, type GatewayConfig } from "../../src/config.ts"

// The real rules run first; the test then listens on its own temporary path.
export const loadGatewayConfig = (env: NodeJS.ProcessEnv): GatewayConfig => {
  const config = loadRealConfig(env)
  const path = env.TEST_RUM_SOCKET
  if (!path) throw new Error("The test needs a socket")
  return { ...config, listen: { kind: "socket", path } }
}
