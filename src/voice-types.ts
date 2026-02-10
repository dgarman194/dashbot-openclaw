/** Voice session tracking */
export interface VoiceSession {
  id: string
  phone: string
  caller_name?: string
  whitelisted: boolean
  started_at: number
  transcript_count: number
  last_activity: number
}

/** A single transcript line */
export interface VoiceTranscript {
  session_id: string
  role: "user" | "assistant"
  text: string
  timestamp: number
}

/** Response from OpenClaw back to garbo-phone */
export interface VoiceResponse {
  type: "inject" | "action" | "info"
  /** Text for Grok to speak */
  text?: string
  /** Action details (e.g., SMS sent, image generated) */
  action?: string
  /** Additional metadata */
  metadata?: Record<string, unknown>
}

/** POST /voice/session/start request body */
export interface VoiceSessionStartRequest {
  session_id: string
  phone: string
  caller_name?: string
  whitelisted?: boolean
}

/** POST /voice/transcript request body */
export interface VoiceTranscriptRequest {
  session_id: string
  role?: "user" | "assistant"
  text: string
}
