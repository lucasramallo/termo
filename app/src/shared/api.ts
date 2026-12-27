// What the preload exposes to the renderer as `window.termo`, and the IPC
// channels behind it.

import type {
  Agent,
  AgentName,
  AgentStatus,
  DaemonEvent,
  EngineSnapshot,
  Project,
  Session,
  SessionKind,
  Settings
} from './protocol'

export type { Agent, AgentName, AgentStatus, DaemonEvent, EngineSnapshot, Project, Session, SessionKind, Settings }

export type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string }

/** What an attach will send before what is new. Offsets count from the start of the session. */
export interface Replay {
  replayStart: number
  replayEnd: number
  /**
   * Sequences that set the modes in force at `replayStart`, if the output that
   * set them is gone. An engine from before an update does not send it.
   */
  prelude?: string
}

export type ConnectionStatus ='connecting' | 'connected' | 'lost'

/** The values of `NodeJS.Platform`, which the renderer cannot import. */
export type Platform =
  | 'aix'
  | 'android'
  | 'cygwin'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'netbsd'
  | 'openbsd'
  | 'sunos'
  | 'win32'

export interface Layout {
  version: 1
  projectId: string | null
  open: string[]
  panes: Record<string, number[]>
  split: number
}

export interface TermoApi {
  platform: Platform
  state(): Promise<Result<EngineSnapshot>>
  /** Opens the folder picker; the value is null if it is cancelled. */
  addProject(): Promise<Result<Project | null>>
  removeProject(id: string): Promise<Result<void>>
  createSession(p: { projectId: string; kind: SessionKind; cols: number; rows: number }): Promise<Result<Session>>
  renameSession(id: number, title: string): Promise<Result<Session>>
  closeSession(id: number): Promise<Result<void>>
  /** The person is looking at the session. */
  seen(id: number): void
  resize(id: number, cols: number, rows: number): void
  attach(id: number): Promise<Result<Replay>>
  detach(id: number): void
  ack(id: number, offset: number): void
  input(id: number, data: string | Uint8Array): void
  loadLayout(): Promise<Layout | null>
  saveLayout(layout: Layout): void
  copy(text: string): void
  paste(): Promise<string>
  openLink(url: string): void
  restartDaemon(): Promise<Result<void>>
  onEvent(cb: (e: DaemonEvent) => void): () => void
  onOutput(cb: (id: number, offset: number, data: Uint8Array) => void): () => void
  onConnection(cb: (s: ConnectionStatus) => void): () => void
  /** A click on a notification, even one from before the page was there. */
  onOpenSession(cb: (id: number) => void): () => void
}

export const channels = {
  // Requests with an answer.
  state: 'termo:state',
  addProject: 'termo:add-project',
  removeProject: 'termo:remove-project',
  createSession: 'termo:create-session',
  renameSession: 'termo:rename-session',
  closeSession: 'termo:close-session',
  attach: 'termo:attach',
  loadLayout: 'termo:load-layout',
  paste: 'termo:paste',
  restartDaemon: 'termo:restart-daemon',
  connectionStatus: 'termo:connection-status',
  requestedSession: 'termo:requested-session',
  // Fire and forget.
  seen: 'termo:seen',
  resize: 'termo:resize',
  detach: 'termo:detach',
  ack: 'termo:ack',
  input: 'termo:input',
  saveLayout: 'termo:save-layout',
  copy: 'termo:copy',
  openLink: 'termo:open-link',
  // From the main process to the renderer.
  event: 'termo:event',
  output: 'termo:output',
  connection: 'termo:connection',
  /** Without the id, which the page asks for: one that is loading would miss it. */
  openSession: 'termo:open-session'
} as const
