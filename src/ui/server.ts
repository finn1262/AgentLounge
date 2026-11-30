import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import type { Hub } from "../hub"
import { home } from "../store"

export interface UiServer {
  url: string
  stop(): Promise<void>
}

const COOKIE = "agentmessage_ui"
const TICK_MS = 1000
const RETRY_MS = 2000
const MAX_CLIENTS = 8
const COOKIE_MAX_AGE = 86_400

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'"

interface StaticFile {
  path: string
  type: string
}

const STATIC = new Map<string, StaticFile>([
  ["/", { path: fileURLToPath(new URL("./index.html", import.meta.url)), type: "text/html; charset=utf-8" }],
  ["/app.css", { path: fileURLToPath(new URL("./app.css", import.meta.url)), type: "text/css; charset=utf-8" }],
  ["/app.js", { path: fileURLToPath(new URL("./app.js", import.meta.url)), type: "text/javascript; charset=utf-8" }],
])

interface Client {
  response: ServerResponse
  closed: boolean
  busy: boolean
  timer?: ReturnType<typeof setInterval>
}

function baseHeaders(type?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
  }
  if (type) headers["Content-Type"] = type
  return headers
}

function text(
  response: ServerResponse,
  status: number,
  body: string,
  extra: Record<string, string> = {},
): void {
  response.writeHead(status, { ...baseHeaders("text/plain; charset=utf-8"), ...extra })
  response.end(body)
}

function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8")
  const b = Buffer.from(right, "utf8")
  return a.length === b.length && timingSafeEqual(a, b)
}

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false
  return /^(127\.0\.0\.1|localhost):\d{1,5}$/.test(host)
}

function cookieToken(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie
  if (!header) return undefined
  for (const part of header.split(";")) {
    const index = part.indexOf("=")
    if (index === -1) continue
    if (part.slice(0, index).trim() !== COOKIE) continue
    return part.slice(index + 1).trim()
  }
  return undefined
}

async function writeUiFile(file: string, record: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + "." + process.pid + ".tmp"
  await writeFile(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => undefined)
  await rename(tmp, file)
  await chmod(file, 0o600).catch(() => undefined)
}

async function removeUiFile(file: string, token: string): Promise<void> {
  try {
    const record = JSON.parse(await readFile(file, "utf8")) as { token?: unknown } | null
    if (record && typeof record === "object" && record.token === token) {
      await unlink(file)
    }
  } catch {
    // Another instance may have replaced or removed the file first.
  }
}

export async function startUi(ctx: Plugin.Context, hub: Hub): Promise<UiServer> {
  void ctx
  const token = randomBytes(18).toString("hex")
  const startedAt = new Date().toISOString()
  const clients = new Set<Client>()
  let stopping: Promise<void> | undefined

  const events = (request: IncomingMessage, response: ServerResponse): void => {
    if (clients.size >= MAX_CLIENTS) {
      text(response, 503, "Too many dashboard connections.")
      return
    }

    const client: Client = { response, closed: false, busy: false }
    clients.add(client)

    response.writeHead(200, {
      ...baseHeaders("text/event-stream; charset=utf-8"),
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    })
    response.write("retry: " + RETRY_MS + "\n\n")

    const close = () => {
      if (client.closed) return
      client.closed = true
      if (client.timer) clearInterval(client.timer)
      clients.delete(client)
      try {
        response.end()
      } catch {
        // The socket may already be gone.
      }
    }

    const push = async () => {
      if (client.closed || client.busy) return
      client.busy = true
      try {
        const snapshot = await hub.snapshot()
        if (client.closed) return
        response.write("id: " + Date.now() + "\ndata: " + JSON.stringify(snapshot) + "\n\n")
      } catch {
        // A snapshot failure must not tear down the stream; the next tick retries.
      } finally {
        client.busy = false
      }
    }

    client.timer = setInterval(() => {
      void push()
    }, TICK_MS)

    response.on("close", close)
    response.on("error", close)
    if (client.closed) clearInterval(client.timer)
    void push()
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!hostAllowed(request.headers.host)) {
      text(response, 403, "Forbidden")
      return
    }

    const method = (request.method ?? "GET").toUpperCase()
    const url = new URL(request.url ?? "/", "http://127.0.0.1")

    if (url.pathname === "/health") {
      response.writeHead(200, baseHeaders("application/json; charset=utf-8"))
      response.end(JSON.stringify({ ok: true }))
      return
    }

    if (method !== "GET" && method !== "HEAD") {
      text(response, 405, "Method not allowed", { Allow: "GET, HEAD" })
      return
    }

    if (url.pathname === "/" && url.searchParams.has("token")) {
      const supplied = url.searchParams.get("token") ?? ""
      if (!sameToken(supplied, token)) {
        text(response, 401, "Unauthorized")
        return
      }
      response.writeHead(302, {
        ...baseHeaders(),
        Location: "/",
        "Set-Cookie":
          COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + COOKIE_MAX_AGE,
      })
      response.end()
      return
    }

    const cookie = cookieToken(request)
    if (!cookie || !sameToken(cookie, token)) {
      text(response, 401, "Unauthorized. Open the link from agentmessage_ui.")
      return
    }

    if (url.pathname === "/api/state") {
      if (method !== "GET") {
        text(response, 405, "Method not allowed", { Allow: "GET" })
        return
      }
      const snapshot = await hub.snapshot()
      response.writeHead(200, baseHeaders("application/json; charset=utf-8"))
      response.end(JSON.stringify(snapshot))
      return
    }

    if (url.pathname === "/api/events") {
      if (method !== "GET") {
        text(response, 405, "Method not allowed", { Allow: "GET" })
        return
      }
      events(request, response)
      return
    }

    const file = STATIC.get(url.pathname)
    if (file) {
      try {
        const body = await readFile(file.path)
        response.writeHead(200, baseHeaders(file.type))
        response.end(method === "HEAD" ? undefined : body)
      } catch {
        text(response, 404, "Not found")
      }
      return
    }

    text(response, 404, "Not found")
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      console.error(
        "[agentmessage] dashboard request failed:",
        error instanceof Error ? error.message : String(error),
      )
      if (!response.headersSent) {
        text(response, 500, "Internal error")
      } else {
        try {
          response.end()
        } catch {
          // The socket may already be gone.
        }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(0, "127.0.0.1")
  })

  server.on("error", (error) => {
    console.error("[agentmessage] dashboard server error:", error.message)
  })

  const address = server.address()
  if (!address || typeof address !== "object") {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error("Dashboard server did not report a local port.")
  }
  const port = address.port
  const origin = "http://127.0.0.1:" + port
  const file = join(home(), "ui.json")

  try {
    await writeUiFile(file, { url: origin + "/?token=" + token, token, pid: process.pid, startedAt })
  } catch (error) {
    console.error(
      "[agentmessage] could not write ui.json:",
      error instanceof Error ? error.message : String(error),
    )
  }

  console.log("[agentmessage] dashboard " + origin + " (call agentmessage_ui for link)")

  const stop = (): Promise<void> => {
    if (stopping) return stopping
    stopping = (async () => {
      for (const client of clients) {
        if (client.timer) clearInterval(client.timer)
        client.closed = true
        try {
          client.response.end()
        } catch {
          // The socket may already be gone.
        }
      }
      clients.clear()
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        server.closeAllConnections()
      })
      await removeUiFile(file, token)
    })()
    return stopping
  }

  return { url: origin + "/?token=" + token, stop }
}
