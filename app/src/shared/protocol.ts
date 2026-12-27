// The engine protocol, as described in docs/plans/plano-da-entrega-1.md.

export const PROTOCOL_VERSION = 1

/** Largest value accepted in the length prefix (type byte plus payload). */
export const MAX_FRAME_LEN = 8 * 1024 * 1024

export type SessionKind = 'shell' | 'claude' | 'codex'

export interface Project {
  id: string
  name: string
  path: string
  color: string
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
}

export type DaemonEvent =
  | { event: 'project.added'; data: Project }
  | { event: 'project.removed'; data: { id: string } }
  | { event: 'session.created'; data: Session }
  | { event: 'session.updated'; data: Session }
  | { event: 'session.closed'; data: { id: number } }
  /**
   * Only to a client attached to it that fell behind: the next output starts at
   * `offset`, with the modes that `prelude` sets.
   */
  | { event: 'session.skipped'; data: { id: number; offset: number; prelude: string } }
