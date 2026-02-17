import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export interface StatusSession {
  key: string
  kind: string
  model: string
  tokens: string
  context_percent: number
  age: string
  flags: string
}

export interface StatusCronJob {
  id: string
  name: string
  schedule: string
  next_run: string
  last_run: string
  status: string
  target: string
  agent: string
  error?: string
}

export interface CronError {
  job_name: string
  error: string
  timestamp: number
}

export interface StatusMemory {
  backend: "qmd" | "openclaw"
  // qmd fields
  file_count: number
  vector_count: number
  index_size: string
  updated: string
  collections: Array<{
    name: string
    pattern: string
    files: number
    updated: string
  }>
  // openclaw fields (used when backend=openclaw)
  chunk_count: number
  dirty: boolean
  sources: string
  vector_ready: boolean
  fts_ready: boolean
  cache_count: number
}

export interface StatusData {
  agent_status: {
    running: boolean
    session_count: number
    main_session_age: string
    main_model: string
  }
  token_burn: {
    main_tokens: string
    main_context_percent: number
    total_sessions: number
    model: string
  }
  tasks: {
    cron_jobs: StatusCronJob[]
    pending_count: number
    next_job: string | null
    cron_health: "healthy" | "degraded" | "failing"
    cron_errors: CronError[]
  }
  memory: StatusMemory
  session_health: {
    uptime: string
    model: string
    context_percent: number
    tokens: string
    session_key: string
  }
  sessions: StatusSession[]
  fetched_at: string
}

interface Logger {
  info: (msg: string) => void
  warn: (msg: string) => void
  error: (msg: string) => void
  debug: (msg: string) => void
}

const OPENCLAW_STATE_DIR = join(homedir(), ".openclaw")
const SESSIONS_PATH = join(OPENCLAW_STATE_DIR, "agents", "main", "sessions", "sessions.json")
const CRON_PATH = join(OPENCLAW_STATE_DIR, "cron", "jobs.json")
const MEMORY_DB_PATH = join(OPENCLAW_STATE_DIR, "memory", "main.sqlite")

export function formatTokens(total: number, context: number): string {
  const fmt = (n: number): string => {
    if (n >= 1000) return `${Math.round(n / 1000)}k`
    return String(n)
  }
  return `${fmt(total)}/${fmt(context)}`
}

export function formatAge(ms: number): string {
  if (ms < 0) ms = 0
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

export function formatRelativeTime(targetMs: number, nowMs: number): string {
  const diffMs = targetMs - nowMs
  const absDiff = Math.abs(diffMs)
  const seconds = Math.floor(absDiff / 1000)
  const prefix = diffMs > 0 ? "in " : ""
  const suffix = diffMs <= 0 ? " ago" : ""

  if (seconds < 60) return `${prefix}${seconds}s${suffix}`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${prefix}${minutes}m${suffix}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${prefix}${hours}h${suffix}`
  const days = Math.floor(hours / 24)
  return `${prefix}${days}d${suffix}`
}

export function readSessions(): StatusSession[] {
  if (!existsSync(SESSIONS_PATH)) return []

  try {
    const raw = JSON.parse(readFileSync(SESSIONS_PATH, "utf-8")) as Record<string, {
      sessionId?: string
      updatedAt?: number
      model?: string
      contextTokens?: number
      totalTokens?: number
      inputTokens?: number
      outputTokens?: number
      systemSent?: boolean
      abortedLastRun?: boolean
    }>

    const now = Date.now()
    return Object.entries(raw).map(([key, session]) => {
      const totalTokens = session.totalTokens ?? 0
      const contextTokens = session.contextTokens ?? 200000
      const contextPercent = contextTokens > 0 ? Math.round((totalTokens / contextTokens) * 100) : 0
      const ageMs = session.updatedAt ? now - session.updatedAt : 0
      const kind = key.includes("cron:") ? "cron" : key.includes("subagent:") ? "subagent" : "direct"

      const flags: string[] = []
      if (session.systemSent) flags.push("system")
      if (session.sessionId) flags.push(`id:${session.sessionId}`)

      return {
        key,
        kind,
        model: session.model ?? "unknown",
        tokens: formatTokens(totalTokens, contextTokens),
        context_percent: contextPercent,
        age: formatAge(ageMs),
        flags: flags.join(", "),
      }
    }).sort((a, b) => {
      // Main session first, then by key
      if (a.key.includes("agent:main:main")) return -1
      if (b.key.includes("agent:main:main")) return 1
      return a.key.localeCompare(b.key)
    })
  } catch {
    return []
  }
}

export function readCronJobs(): StatusCronJob[] {
  if (!existsSync(CRON_PATH)) return []

  try {
    const raw = JSON.parse(readFileSync(CRON_PATH, "utf-8")) as {
      jobs: Array<{
        id: string
        name: string
        enabled?: boolean
        schedule?: { kind?: string; expr?: string }
        sessionTarget?: string
        state?: {
          nextRunAtMs?: number
          lastRunAtMs?: number
          lastStatus?: string
          lastError?: string
        }
        payload?: { kind?: string }
      }>
    }

    const now = Date.now()
    return (raw.jobs ?? [])
      .filter(j => j.enabled !== false)
      .map(job => ({
        id: job.id,
        name: job.name,
        schedule: job.schedule?.kind === "cron" ? `cron ${job.schedule.expr ?? ""}` : (job.schedule?.kind ?? "unknown"),
        next_run: job.state?.nextRunAtMs ? formatRelativeTime(job.state.nextRunAtMs, now) : "-",
        last_run: job.state?.lastRunAtMs ? formatRelativeTime(job.state.lastRunAtMs, now) : "-",
        status: job.state?.lastStatus ?? "idle",
        target: job.sessionTarget ?? "unknown",
        agent: "default",
        error: job.state?.lastError,
      }))
  } catch {
    return []
  }
}

export function readCronErrors(): CronError[] {
  if (!existsSync(CRON_PATH)) return []

  try {
    const raw = JSON.parse(readFileSync(CRON_PATH, "utf-8")) as {
      jobs: Array<{
        name: string
        enabled?: boolean
        state?: {
          lastRunAtMs?: number
          lastError?: string
          lastStatus?: string
        }
      }>
    }

    const now = Date.now()
    const errors: CronError[] = []

    for (const job of raw.jobs ?? []) {
      if (job.enabled === false) continue
      if (!job.state?.lastError) continue
      if (job.state.lastStatus === "ok") continue // Don't include if last run was successful

      errors.push({
        job_name: job.name,
        error: job.state.lastError,
        timestamp: job.state.lastRunAtMs ?? now,
      })
    }

    return errors
  } catch {
    return []
  }
}

export function calculateCronHealth(jobs: StatusCronJob[], errors: CronError[]): "healthy" | "degraded" | "failing" {
  if (errors.length === 0) return "healthy"
  
  const recentErrors = errors.filter(e => Date.now() - e.timestamp < 3600000) // Last hour
  if (recentErrors.length === 0) return "healthy"
  
  const errorRate = recentErrors.length / Math.max(jobs.length, 1)
  if (errorRate >= 0.5) return "failing"
  if (errorRate > 0) return "degraded"
  
  return "healthy"
}

function emptyMemoryStats(): StatusMemory {
  return {
    backend: "openclaw",
    file_count: 0,
    vector_count: 0,
    index_size: "unknown",
    updated: "unknown",
    collections: [],
    chunk_count: 0,
    dirty: false,
    sources: "unknown",
    vector_ready: false,
    fts_ready: false,
    cache_count: 0,
  }
}

function readQmdStats(): StatusMemory | null {
  try {
    const output = execSync("qmd status", {
      timeout: 5000,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${join(homedir(), ".bun/bin")}:${process.env.PATH}` },
    }).trim()

    const stats = emptyMemoryStats()
    stats.backend = "qmd"

    const filesMatch = output.match(/Total:\s+(\d+)\s+files/)
    if (filesMatch) stats.file_count = parseInt(filesMatch[1], 10)

    const vectorsMatch = output.match(/Vectors:\s+(\d+)\s+embedded/)
    if (vectorsMatch) stats.vector_count = parseInt(vectorsMatch[1], 10)

    const sizeMatch = output.match(/Size:\s+(.+)/)
    if (sizeMatch) stats.index_size = sizeMatch[1].trim()

    const updatedMatch = output.match(/Updated:\s+(.+)/)
    if (updatedMatch) stats.updated = updatedMatch[1].trim()

    const collectionRegex = /^\s{2}(\w+)\s+\(qmd:\/\/\w+\/\)\s*\n\s+Pattern:\s+(.+)\n\s+Files:\s+(\d+)(?:\s+\(updated\s+(.+?)\))?/gm
    let match
    while ((match = collectionRegex.exec(output)) !== null) {
      stats.collections.push({
        name: match[1],
        pattern: match[2].trim(),
        files: parseInt(match[3], 10),
        updated: match[4]?.trim() ?? "unknown",
      })
    }

    return stats
  } catch {
    return null
  }
}

function readOpenclawStats(): StatusMemory {
  const stats = emptyMemoryStats()
  stats.backend = "openclaw"

  if (!existsSync(MEMORY_DB_PATH)) return stats

  try {
    const result = execSync(
      `sqlite3 "${MEMORY_DB_PATH}" "SELECT ` +
      `(SELECT COUNT(*) FROM files) as files, ` +
      `(SELECT COUNT(*) FROM chunks) as chunks, ` +
      `(SELECT COUNT(*) FROM embedding_cache) as cache"`,
      { timeout: 3000, encoding: "utf-8" },
    ).trim()

    const parts = result.split("|")
    if (parts.length >= 3) {
      stats.file_count = parseInt(parts[0], 10) || 0
      stats.chunk_count = parseInt(parts[1], 10) || 0
      stats.cache_count = parseInt(parts[2], 10) || 0
    }

    stats.vector_ready = stats.chunk_count > 0
    stats.fts_ready = stats.chunk_count > 0
    stats.sources = "memory, sessions"
  } catch {
    // SQLite query failed
  }

  return stats
}

/**
 * Read memory stats from either qmd or OpenClaw's built-in index.
 *
 * Backend selection (DASHBOT_MEMORY_BACKEND env var):
 *   "qmd"      — use qmd (fails silently to openclaw if unavailable)
 *   "openclaw"  — use OpenClaw's SQLite memory index
 *   unset       — auto-detect: try qmd first, fall back to openclaw
 */
export function readMemoryStats(): StatusMemory {
  const backend = process.env.DASHBOT_MEMORY_BACKEND?.toLowerCase()

  if (backend === "openclaw") return readOpenclawStats()
  if (backend === "qmd") return readQmdStats() ?? readOpenclawStats()

  // Auto-detect: prefer qmd, fall back to openclaw
  return readQmdStats() ?? readOpenclawStats()
}

export function gatherStatusData(): StatusData {
  const sessions = readSessions()
  const cronJobs = readCronJobs()
  const cronErrors = readCronErrors()
  const cronHealth = calculateCronHealth(cronJobs, cronErrors)
  const memory = readMemoryStats()

  const mainSession = sessions.find(s => s.key.includes("agent:main:main"))

  const now = new Date()
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const fetchedAt = now.toLocaleString("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).replace(",", "") + ` ${tz.split("/").pop()}`

  return {
    agent_status: {
      running: mainSession !== undefined,
      session_count: sessions.length,
      main_session_age: mainSession?.age ?? "unknown",
      main_model: mainSession?.model ?? "unknown",
    },
    token_burn: {
      main_tokens: mainSession?.tokens ?? "0/0",
      main_context_percent: mainSession?.context_percent ?? 0,
      total_sessions: sessions.length,
      model: mainSession?.model ?? "unknown",
    },
    tasks: {
      cron_jobs: cronJobs,
      pending_count: cronJobs.filter(j => j.status === "idle").length,
      next_job: cronJobs
        .filter(j => j.next_run.startsWith("in "))
        .sort((a, b) => a.next_run.localeCompare(b.next_run))[0]?.name ?? null,
      cron_health: cronHealth,
      cron_errors: cronErrors,
    },
    memory,
    session_health: {
      uptime: mainSession?.age ?? "unknown",
      model: mainSession?.model ?? "unknown",
      context_percent: mainSession?.context_percent ?? 0,
      tokens: mainSession?.tokens ?? "0/0",
      session_key: mainSession?.key ?? "unknown",
    },
    sessions,
    fetched_at: fetchedAt,
  }
}

interface SessionState {
  kind: string
  model: string
  totalTokens: number
  updatedAt: number
  lastRunAtMs?: number // for cron jobs
}

interface AgentEventPayload {
  event_type: string
  agent_label: string | null
  session_key: string | null
  model: string | null
  description: string | null
  metadata: Record<string, unknown> | null
}

export class StatusReporter {
  private log: Logger
  private timer: ReturnType<typeof setInterval> | null = null
  private intervalMs: number
  private sendCallback: ((data: StatusData) => void) | null = null
  private eventCallback: ((event: AgentEventPayload) => Promise<void>) | null = null
  private active = false
  
  // Track session state between polls
  private previousSessions = new Map<string, SessionState>()
  private stableTokenCounts = new Map<string, number>() // Track consecutive polls with same token count

  constructor(log: Logger, intervalMs = 15000) {
    this.log = log
    this.intervalMs = intervalMs
  }

  /** Start on-demand reporting (when status page viewers are active) */
  start(sendCallback: (data: StatusData) => void, eventCallback?: (event: AgentEventPayload) => Promise<void>): void {
    if (this.active) {
      this.log.warn?.("[status-reporter] Already active")
      return
    }

    this.log.info?.("[status-reporter] Starting on-demand status reporting")
    this.sendCallback = sendCallback
    this.eventCallback = eventCallback ?? null
    this.active = true
    
    void this.report()
    this.timer = setInterval(() => void this.report(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.sendCallback = null
    this.eventCallback = null
    this.active = false
    this.previousSessions.clear()
    this.stableTokenCounts.clear()
    this.log.info?.("[status-reporter] Stopped")
  }

  isActive(): boolean {
    return this.active
  }

  private parseSessionLabel(sessionKey: string): string {
    // Extract a human-readable label from session key
    // e.g., "agent:main:subagent:abc-123" -> "subagent:abc-123"
    const parts = sessionKey.split(":")
    if (parts.includes("subagent") && parts.length >= 4) {
      return `subagent:${parts[parts.length - 1].substring(0, 8)}`
    }
    if (parts.includes("cron") && parts.length >= 4) {
      return `cron:${parts[parts.length - 1]}`
    }
    return sessionKey
  }

  private async postEvent(event: AgentEventPayload): Promise<void> {
    if (this.eventCallback) {
      try {
        await this.eventCallback(event)
      } catch (err) {
        this.log.error?.(`[status-reporter] Failed to post event: ${String(err)}`)
      }
    }
  }

  private async detectSessionChanges(currentSessions: Record<string, SessionState>, cronJobs: StatusCronJob[]): Promise<void> {
    const currentKeys = new Set(Object.keys(currentSessions))
    const previousKeys = new Set(this.previousSessions.keys())

    // Detect new sessions (spawned)
    for (const key of currentKeys) {
      if (!previousKeys.has(key)) {
        const session = currentSessions[key]
        
        // Only track subagent and cron sessions
        if (session.kind === "subagent" || session.kind === "cron") {
          const label = this.parseSessionLabel(key)
          const description = session.kind === "subagent" 
            ? "Subagent spawned"
            : "Cron job started"

          this.log.info?.(`[status-reporter] Detected new ${session.kind} session: ${label}`)
          
          await this.postEvent({
            event_type: "spawned",
            agent_label: label,
            session_key: key,
            model: session.model,
            description,
            metadata: {
              kind: session.kind,
              totalTokens: session.totalTokens,
              spawned_at: session.updatedAt,
            },
          })
        }
      }
    }

    // Detect completed sessions (disappeared or tokens stopped growing)
    for (const [key, prevState] of this.previousSessions) {
      if (!currentKeys.has(key)) {
        // Session disappeared - completed
        if (prevState.kind === "subagent" || prevState.kind === "cron") {
          const label = this.parseSessionLabel(key)
          const description = prevState.kind === "subagent"
            ? "Subagent completed"
            : "Cron job completed"

          this.log.info?.(`[status-reporter] Detected completed ${prevState.kind} session: ${label}`)

          await this.postEvent({
            event_type: "completed",
            agent_label: label,
            session_key: key,
            model: prevState.model,
            description,
            metadata: {
              kind: prevState.kind,
              totalTokens: prevState.totalTokens,
              completed_at: Date.now(),
            },
          })

          this.stableTokenCounts.delete(key)
        }
      } else {
        // Session still exists - check if tokens stopped growing
        const currentState = currentSessions[key]
        
        if (prevState.kind === "subagent" || prevState.kind === "cron") {
          if (currentState.totalTokens === prevState.totalTokens && currentState.totalTokens > 0) {
            const stableCount = (this.stableTokenCounts.get(key) ?? 0) + 1
            this.stableTokenCounts.set(key, stableCount)

            // If tokens haven't grown for 2+ consecutive polls, mark as completed
            if (stableCount >= 2) {
              const label = this.parseSessionLabel(key)
              const description = prevState.kind === "subagent"
                ? "Subagent completed (tokens stable)"
                : "Cron job completed (tokens stable)"

              this.log.info?.(`[status-reporter] Detected completed ${prevState.kind} session (stable tokens): ${label}`)

              await this.postEvent({
                event_type: "completed",
                agent_label: label,
                session_key: key,
                model: currentState.model,
                description,
                metadata: {
                  kind: currentState.kind,
                  totalTokens: currentState.totalTokens,
                  completed_at: Date.now(),
                  reason: "tokens_stable",
                },
              })

              // Don't send duplicate completion events
              this.stableTokenCounts.set(key, -999)
            }
          } else {
            // Tokens changed - reset stable count
            this.stableTokenCounts.set(key, 0)
          }
        }
      }
    }

    // Detect cron job runs (lastRunAtMs changed)
    const cronJobsMap = new Map(cronJobs.map(job => [job.id, job]))
    
    for (const [jobId, job] of cronJobsMap) {
      // Check if this cron has an associated session
      const sessionKey = Object.keys(currentSessions).find(k => k.includes(`cron:${jobId}`))
      
      if (sessionKey) {
        const session = currentSessions[sessionKey]
        const prevSession = this.previousSessions.get(sessionKey)
        
        // New cron run detected (lastRunAtMs changed)
        if (prevSession && session.lastRunAtMs && session.lastRunAtMs !== prevSession.lastRunAtMs) {
          const label = `cron:${job.name}`
          
          this.log.info?.(`[status-reporter] Detected cron run: ${label}`)
          
          await this.postEvent({
            event_type: "spawned",
            agent_label: label,
            session_key: sessionKey,
            model: session.model,
            description: "Cron job triggered",
            metadata: {
              kind: "cron",
              job_id: jobId,
              job_name: job.name,
              schedule: job.schedule,
              lastRunAtMs: session.lastRunAtMs,
            },
          })
        }
      }
    }

    // Update previous sessions map
    this.previousSessions.clear()
    for (const [key, state] of Object.entries(currentSessions)) {
      this.previousSessions.set(key, state)
    }
  }

  async report(): Promise<void> {
    if (!this.sendCallback) return

    try {
      const data = gatherStatusData()
      this.sendCallback(data)

      // Track session changes for event generation
      if (this.eventCallback && existsSync(SESSIONS_PATH)) {
        const raw = JSON.parse(readFileSync(SESSIONS_PATH, "utf-8")) as Record<string, {
          sessionId?: string
          updatedAt?: number
          model?: string
          contextTokens?: number
          totalTokens?: number
        }>

        const currentSessions: Record<string, SessionState> = {}
        
        for (const [key, session] of Object.entries(raw)) {
          const kind = key.includes("cron:") ? "cron" : key.includes("subagent:") ? "subagent" : "direct"
          
          currentSessions[key] = {
            kind,
            model: session.model ?? "unknown",
            totalTokens: session.totalTokens ?? 0,
            updatedAt: session.updatedAt ?? Date.now(),
          }
        }

        // Merge in cron job lastRunAtMs data
        const cronJobs = data.tasks.cron_jobs
        const cronJobsData = existsSync(CRON_PATH) 
          ? JSON.parse(readFileSync(CRON_PATH, "utf-8")) as { jobs: Array<{ id: string; state?: { lastRunAtMs?: number } }> }
          : { jobs: [] }

        for (const job of cronJobsData.jobs ?? []) {
          const sessionKey = Object.keys(currentSessions).find(k => k.includes(`cron:${job.id}`))
          if (sessionKey && job.state?.lastRunAtMs) {
            currentSessions[sessionKey].lastRunAtMs = job.state.lastRunAtMs
          }
        }

        await this.detectSessionChanges(currentSessions, cronJobs)
      }
    } catch (err) {
      this.log.error?.(`[status-reporter] Failed to gather/send status: ${String(err)}`)
    }
  }
}
