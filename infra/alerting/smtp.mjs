// Minimal RFC 5321 SMTP transport for alert emails. It uses only Node built-ins, supports plain,
// STARTTLS and implicit TLS, AUTH PLAIN with LOGIN fallback and never puts credentials in logs or
// error messages.
import net from "node:net"
import tls from "node:tls"

class LineReader {
  constructor(socket) {
    this.buffer = ""
    this.lines = []
    this.pending = []
    this.closed = false
    this.onData = (chunk) => {
      this.buffer += chunk.toString("utf8")
      for (;;) {
        const index = this.buffer.indexOf("\n")
        if (index < 0) break
        let line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        const waiter = this.pending.shift()
        if (waiter) waiter.resolve(line)
        else this.lines.push(line)
      }
    }
    this.onError = () => {
      if (this.closed) return
      this.closed = true
      for (const waiter of this.pending.splice(0)) waiter.reject(new Error("connection error"))
    }
    this.onClose = () => this.onError()
    socket.on("data", this.onData)
    socket.on("error", this.onError)
    socket.on("close", this.onClose)
  }

  detach(socket) {
    socket.off("data", this.onData)
    socket.off("error", this.onError)
    socket.off("close", this.onClose)
  }

  readLine() {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift())
    if (this.closed) return Promise.reject(new Error("connection closed"))
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }))
  }

  async readResponse() {
    const lines = []
    for (;;) {
      const line = await this.readLine()
      if (!/^\d{3}(?:[ -]|$)/.test(line)) throw new Error("invalid SMTP response")
      lines.push(line)
      const separator = line[3] ?? " "
      if (separator === " ") return { code: Number(line.slice(0, 3)), lines }
      if (separator !== "-") throw new Error("invalid SMTP response")
    }
  }
}

const withTimeout = (socket, timeoutMs, errorMessage) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(errorMessage))
    }, timeoutMs)
  })
  return { timeout, clear: () => clearTimeout(timer) }
}

const connect = (options, timeoutMs) =>
  new Promise((resolve, reject) => {
    const socket =
      options.tls === "tls"
        ? tls.connect({
            host: options.host,
            port: options.port,
            servername: options.servername ?? options.host,
            rejectUnauthorized: true,
          })
        : net.connect({ host: options.host, port: options.port })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      socket.off("error", onError)
      socket.off("timeout", onTimeout)
      socket.setTimeout(0)
      if (error) {
        socket.destroy()
        reject(error)
      } else resolve(socket)
    }
    const onError = () => finish(new Error("SMTP connection failed"))
    const onTimeout = () => finish(new Error("SMTP connection timed out"))
    socket.once("error", onError)
    socket.once("timeout", onTimeout)
    socket.setTimeout(timeoutMs)
    socket.once(options.tls === "tls" ? "secureConnect" : "connect", () => finish(undefined))
  })

const command = async (socket, reader, timeoutMs, line, expected) => {
  socket.write(`${line}\r\n`)
  const { timeout, clear } = withTimeout(socket, timeoutMs, "SMTP response timed out")
  try {
    const response = await Promise.race([reader.readResponse(), timeout])
    if (!expected.includes(response.code))
      throw new Error(`SMTP rejected command (${response.code})`)
    return response
  } finally {
    clear()
  }
}

const upgradeTls = async (socket, reader, options, timeoutMs) => {
  reader.detach(socket)
  socket.setTimeout(0)
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: options.servername ?? options.host,
      rejectUnauthorized: true,
    })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      secure.off("error", onError)
      secure.off("timeout", onTimeout)
      secure.setTimeout(0)
      if (error) {
        secure.destroy()
        reject(error)
      } else resolve(secure)
    }
    const onError = () => finish(new Error("SMTP STARTTLS failed"))
    const onTimeout = () => finish(new Error("SMTP STARTTLS timed out"))
    secure.once("error", onError)
    secure.once("timeout", onTimeout)
    secure.setTimeout(timeoutMs)
    secure.once("secureConnect", () => finish(undefined))
  })
}

const authenticate = async (socket, reader, options, timeoutMs) => {
  if (!options.username) return
  const plain = Buffer.from(`\u0000${options.username}\u0000${options.password}`).toString("base64")
  socket.write(`AUTH PLAIN ${plain}\r\n`)
  const { timeout, clear } = withTimeout(socket, timeoutMs, "SMTP authentication timed out")
  let response
  try {
    response = await Promise.race([reader.readResponse(), timeout])
  } finally {
    clear()
  }
  if (response.code === 235) return
  if (response.code !== 504 && response.code !== 502) {
    throw new Error(`SMTP authentication rejected (${response.code})`)
  }
  await command(socket, reader, timeoutMs, "AUTH LOGIN", [334])
  await command(
    socket,
    reader,
    timeoutMs,
    Buffer.from(options.username, "utf8").toString("base64"),
    [334]
  )
  await command(
    socket,
    reader,
    timeoutMs,
    Buffer.from(options.password, "utf8").toString("base64"),
    [235]
  )
}

const dotStuff = (message) =>
  message
    .replace(/\r?\n/g, "\r\n")
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n")

export const sendMail = async (options, mail) => {
  let socket
  let reader
  try {
    socket = await connect(options, options.timeoutMs)
    reader = new LineReader(socket)
    const { timeout: greetingTimeout, clear: clearGreeting } = withTimeout(
      socket,
      options.timeoutMs,
      "SMTP greeting timed out"
    )
    try {
      const greeting = await Promise.race([reader.readResponse(), greetingTimeout])
      if (greeting.code !== 220) throw new Error(`SMTP rejected greeting (${greeting.code})`)
    } finally {
      clearGreeting()
    }
    await command(socket, reader, options.timeoutMs, "EHLO portfolio.alerting", [250])
    if (options.tls === "starttls") {
      await command(socket, reader, options.timeoutMs, "STARTTLS", [220])
      socket = await upgradeTls(socket, reader, options, options.timeoutMs)
      reader = new LineReader(socket)
      await command(socket, reader, options.timeoutMs, "EHLO portfolio.alerting", [250])
    }
    await authenticate(socket, reader, options, options.timeoutMs)
    await command(socket, reader, options.timeoutMs, `MAIL FROM:<${mail.from}>`, [250])
    await command(socket, reader, options.timeoutMs, `RCPT TO:<${mail.to}>`, [250, 251])
    await command(socket, reader, options.timeoutMs, "DATA", [354])
    socket.write(`${dotStuff(mail.message)}\r\n.\r\n`)
    const { timeout, clear } = withTimeout(socket, options.timeoutMs, "SMTP DATA timed out")
    try {
      const response = await Promise.race([reader.readResponse(), timeout])
      if (response.code !== 250) throw new Error(`SMTP rejected message (${response.code})`)
    } finally {
      clear()
    }
    try {
      await command(socket, reader, options.timeoutMs, "QUIT", [221])
    } catch {
      // The message is already accepted; a closing error is not a delivery failure.
    }
    socket.end()
    return
  } catch (error) {
    if (socket) socket.destroy()
    if (error instanceof Error && error.message.startsWith("SMTP ")) throw error
    throw new Error("SMTP connection failed", { cause: error })
  } finally {
    if (reader && socket) reader.detach(socket)
  }
}
