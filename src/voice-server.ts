/**
 * Voice HTTP server for garbo-phone integration.
 *
 * Runs a lightweight HTTP server that accepts voice transcripts
 * and dispatches them through OpenClaw's agent runtime.
 *
 * Endpoints:
 *   POST /voice/session/start  — Start a voice session
 *   POST /voice/transcript      — Submit a transcript line
 *   POST /voice/session/end     — End a voice session
 *   GET  /voice/session/:id     — Get session status + pending responses
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { VoiceSession, VoiceTranscript, VoiceResponse, VoiceSessionStartRequest, VoiceTranscriptRequest } from "./voice-types.js"

interface VoiceServerDeps {
  port: number
  token: string
  log: {
    info: (msg: string) => void
    warn: (msg: string) => void
    error: (msg: string) => void
    debug: (msg: string) => void
  }
  onTranscript: (session: VoiceSession, transcript: VoiceTranscript) => void
  onSessionStart: (session: VoiceSession) => void
  onSessionEnd: (sessionId: string) => void
}

export class VoiceServer {
  private server: ReturnType<typeof createServer> | null = null
  private sessions = new Map<string, VoiceSession>()
  private responseQueues = new Map<string, VoiceResponse[]>()
  private deps: VoiceServerDeps

  constructor(deps: VoiceServerDeps) {
    this.deps = deps
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch(err => {
          this.deps.log.error(`[voice-server] Unhandled error: ${String(err)}`)
          this.sendJson(res, 500, { ok: false, error: "internal error" })
        })
      })

      this.server.listen(this.deps.port, "127.0.0.1", () => {
        this.deps.log.info(`[voice-server] Listening on 127.0.0.1:${this.deps.port}`)
        resolve()
      })

      this.server.on("error", reject)
    })
  }

  stop(): void {
    this.server?.close()
    this.server = null
    this.sessions.clear()
    this.responseQueues.clear()
  }

  /** Queue a response for garbo-phone to pick up */
  queueResponse(sessionId: string, response: VoiceResponse): void {
    const queue = this.responseQueues.get(sessionId) ?? []
    queue.push(response)
    this.responseQueues.set(sessionId, queue)
    const preview = response.text && response.text.length > 50 ? `${response.text.slice(0, 50)}...` : response.text ?? ""
    this.deps.log.info(`[voice-server] ⬆ Queued response: session=${sessionId} type=${response.type} text="${preview}"`)
  }

  getSession(sessionId: string): VoiceSession | undefined {
    return this.sessions.get(sessionId)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://localhost:${this.deps.port}`)
    const path = url.pathname

    // Auth check
    const authHeader = req.headers.authorization
    if (authHeader !== `Bearer ${this.deps.token}`) {
      this.sendJson(res, 401, { ok: false, error: "unauthorized" })
      return
    }

    // Route
    if (req.method === "POST" && path === "/voice/session/start") {
      await this.handleSessionStart(req, res)
    } else if (req.method === "POST" && path === "/voice/transcript") {
      await this.handleTranscript(req, res)
    } else if (req.method === "POST" && path === "/voice/session/end") {
      await this.handleSessionEnd(req, res)
    } else if (req.method === "GET" && path.startsWith("/voice/session/")) {
      this.handleSessionStatus(path, res)
    } else if (req.method === "GET" && path === "/up") {
      this.sendJson(res, 200, { ok: true, sessions: this.sessions.size })
    } else {
      this.sendJson(res, 404, { ok: false, error: "not found" })
    }
  }

  private async handleSessionStart(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readBody(req) as unknown as VoiceSessionStartRequest

    if (!body.session_id || !body.phone) {
      this.sendJson(res, 400, { ok: false, error: "session_id and phone required" })
      return
    }

    const session: VoiceSession = {
      id: body.session_id,
      phone: body.phone,
      caller_name: body.caller_name,
      whitelisted: body.whitelisted ?? false,
      started_at: Date.now(),
      transcript_count: 0,
      last_activity: Date.now(),
    }

    this.sessions.set(session.id, session)
    this.responseQueues.set(session.id, [])
    this.deps.log.info(`[voice-server] Session started: ${session.id} (${session.phone}, whitelisted=${session.whitelisted})`)
    this.deps.onSessionStart(session)
    this.sendJson(res, 200, { ok: true, session_id: session.id })
  }

  private async handleTranscript(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readBody(req) as unknown as VoiceTranscriptRequest & { request_id?: string }

    if (!body.session_id || !body.text) {
      this.sendJson(res, 400, { ok: false, error: "session_id and text required" })
      return
    }

    const session = this.sessions.get(body.session_id)
    if (!session) {
      this.sendJson(res, 404, { ok: false, error: "session not found" })
      return
    }

    const requestId = body.request_id ?? `${body.session_id}-${Date.now()}-unknown`
    const preview = body.text.length > 50 ? `${body.text.slice(0, 50)}...` : body.text
    this.deps.log.debug(`[voice-server] ← Transcript: session=${body.session_id} role=${body.role ?? "user"} request_id=${requestId} text="${preview}"`)

    const transcript: VoiceTranscript = {
      session_id: body.session_id,
      role: body.role ?? "user",
      text: body.text,
      timestamp: Date.now(),
    }

    session.transcript_count++
    session.last_activity = Date.now()

    this.deps.log.debug(`[voice-server] ⚡ Dispatching to agent: session=${body.session_id} request_id=${requestId}`)
    this.deps.onTranscript(session, transcript)

    // Return any pending responses
    const pending = this.responseQueues.get(body.session_id) ?? []
    this.responseQueues.set(body.session_id, [])

    this.deps.log.debug(`[voice-server] → Response: session=${body.session_id} request_id=${requestId} ok=true pending=${pending.length}`)
    this.sendJson(res, 200, { ok: true, responses: pending })
  }

  private async handleSessionEnd(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readBody(req) as { session_id: string }

    if (!body.session_id) {
      this.sendJson(res, 400, { ok: false, error: "session_id required" })
      return
    }

    this.deps.log.info(`[voice-server] Session ended: ${body.session_id}`)
    this.deps.onSessionEnd(body.session_id)
    this.sessions.delete(body.session_id)
    this.responseQueues.delete(body.session_id)

    this.sendJson(res, 200, { ok: true })
  }

  private handleSessionStatus(path: string, res: ServerResponse): void {
    const sessionId = path.split("/").pop()
    if (!sessionId) {
      this.sendJson(res, 400, { ok: false, error: "session_id required" })
      return
    }

    const session = this.sessions.get(sessionId)
    if (!session) {
      this.sendJson(res, 404, { ok: false, error: "session not found" })
      return
    }

    const pending = this.responseQueues.get(sessionId) ?? []
    this.responseQueues.set(sessionId, [])

    this.sendJson(res, 200, { ok: true, session, responses: pending })
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      let data = ""
      req.on("data", chunk => { data += chunk })
      req.on("end", () => {
        try {
          resolve(JSON.parse(data))
        } catch {
          resolve({})
        }
      })
    })
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify(body))
  }
}
