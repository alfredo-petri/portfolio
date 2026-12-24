import { loadGatewayConfig } from "./config.ts"
import { serveGateway } from "./process.ts"

const config = loadGatewayConfig(process.env)
await serveGateway({ config })
