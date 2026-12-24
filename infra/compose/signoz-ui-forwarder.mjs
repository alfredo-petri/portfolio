// Minimal SigNoz UI Unix-socket forwarder (Spec 004, 3.1/T44). It runs inside net-signoz and
// forwards a raw TCP stream from the operator-only Unix socket to the UI HTTP service. The socket
// inherits the operator default ACL from /run/portfolio/signoz-ui (tmpfiles.d) and is chmod 0660
// after bind. No HTTP parsing, credentials, proxy headers or external network access are added.
import net from "node:net"
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs"

const socketPath = process.env.SIGNOZ_UI_SOCKET_PATH ?? "/run/portfolio/signoz-ui/ui.sock"
const upstreamUrl = new URL(process.env.SIGNOZ_UI_UPSTREAM ?? "http://signoz-ui:8080")
const upstreamPort = Number(upstreamUrl.port || 80)
const upstreamHost = upstreamUrl.hostname

const removeOrphan = () => {
  if (!existsSync(socketPath)) return
  const stats = lstatSync(socketPath)
  if (!stats.isSocket()) throw new Error("SIGNOZ_UI_SOCKET_PATH is not a socket")
  unlinkSync(socketPath)
}

removeOrphan()
const server = net.createServer((client) => {
  const upstream = net.connect(upstreamPort, upstreamHost)
  client.on("error", () => upstream.destroy())
  upstream.on("error", () => client.destroy())
  client.pipe(upstream)
  upstream.pipe(client)
  client.on("close", () => upstream.destroy())
  upstream.on("close", () => client.destroy())
})
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o660)
  process.stdout.write(`signoz ui forwarder listening on ${socketPath}\n`)
})
const stop = () => {
  server.close(() => {
    try {
      if (existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath)
    } catch {
      // The socket may already be gone.
    }
    process.exit(0)
  })
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
