// The engine protocol, as described in docs/plans/plano-da-entrega-1.md.

export const PROTOCOL_VERSION = 1

/** Largest value accepted in the length prefix (type byte plus payload). */
export const MAX_FRAME_LEN = 8 * 1024 * 1024

export type SessionKind = 'shell' | 'claude' | 'codex'

export type AgentName = Exclude<SessionKind, 'shell'>

/** `needs` waits for the person; `idle` has nothing to do. */
export type AgentStatus = 'needs' | 'working' | 'done' | 'failed' | 'idle'

export interface Agent {
  name: AgentName
  status: AgentStatus
  /** When it got this status, in milliseconds since the Unix epoch. */
  since: number
  /** One short line. */
  detail: string | null
}

export interface Settings {
  /** Run Codex without the server that all the terminals share. */
  codexOwnProcess: boolean
}

export interface Project {
  id: string
  name: string
  path: string
  color: string
  /** Null without one. An engine from before there were areas does not send it. */
  area?: string | null
}

export interface Session {
  id: number
  projectId: string
  kind: SessionKind
  title: string
  cwd: string
  status: 'running' | 'exited'
  exitCode: number | null
  cols: number
  rows: number
  /** Milliseconds since the Unix epoch. */
  createdAt: number
  /** Null if nothing is known. An engine from before an update does not send it. */
  agent?: Agent | null
  /** The agent called for attention and nobody looked since. As old as `agent`. */
  unread?: boolean
}

/** What `state` answers. */
export interface EngineSnapshot {
  projects: Project[]
  sessions: Session[]
  /** An engine from before an update does not send it. */
  settings?: Settings
}

export type DaemonEvent =
  | { event: 'project.added'; data: Project }
  | { event: 'project.removed'; data: { id: string } }
  /** All of them, after a change of areas. */
  | { event: 'projects.updated'; data: { projects: Project[] } }
  | { event: 'session.created'; data: Session }
  | { event: 'session.updated'; data: Session }
  | { event: 'session.closed'; data: { id: number } }
  /** After the `session.updated` with the same status. */
  | { event: 'session.attention'; data: { id: number; status: AgentStatus } }
  | { event: 'settings.updated'; data: Settings }
  /**
   * Only to a client attached to it that fell behind: the next output starts at
   * `offset`, with the modes that `prelude` sets.
   */
  | { event: 'session.skipped'; data: { id: number; offset: number; prelude: string } }
