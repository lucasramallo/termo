// What the preload exposes to the renderer as `window.termo`, and the IPC
// channels behind it.

import type {
  Agent,
  AgentLimits,
  AgentName,
  AgentStatus,
  Color,
  Container,
  ContainerUsage,
  DaemonEvent,
  Detected,
  EngineSnapshot,
  Environment,
  EnvironmentItem,
  EnvironmentProgress,
  ItemProgress,
  ItemState,
  ItemTarget,
  LimitWindow,
  MonitorSample,
  OpenKind,
  Project,
  RequestChange,
  RequestedItem,
  Service,
  ServiceRequest,
  Session,
  SessionKind,
  Settings,
  Usage
} from './protocol'

export type {
  Agent,
  AgentLimits,
  AgentName,
  AgentStatus,
  Color,
  Container,
  ContainerUsage,
  DaemonEvent,
  Detected,
  EngineSnapshot,
  Environment,
  EnvironmentItem,
  EnvironmentProgress,
  ItemProgress,
  ItemState,
  ItemTarget,
  LimitWindow,
  MonitorSample,
  OpenKind,
  Project,
  RequestChange,
  RequestedItem,
  Service,
  ServiceRequest,
  Session,
  SessionKind,
  Settings,
  Usage
}

export type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string }

/**
 * The plugin that makes an agent tell its status has the name of the agent. In
 * Claude Code it also teaches it to use the services, and Codex has another for that.
 */
export type PluginName = AgentName | 'codex-services'

/**
 * Of a plugin:
 *
 * - `absent`: there is no such agent, or no support for it on this system
 * - `available`: can be installed; also when the person disabled the plugin
 * - `installed`: no notice has come from it yet
 * - `needs-approval`: Codex will not run the hooks before a review in `/hooks`
 * - `outdated`: not the version that Termo brings; installing again updates it
 * - `active`: it works, since a notice has come. Never of `codex-services`, which has none
 */
export type PluginState = 'absent' | 'available' | 'installed' | 'needs-approval' | 'outdated' | 'active'
export type PluginStates = Record<PluginName, PluginState>

/**
 * How the last reading of the limits of Codex went:
 *
 * - `unread`: there was none yet
 * - `read`: `limits` is what came, maybe without any window
 * - `off`: Codex or its plugin is not there, so it is not asked
 * - `unavailable`: Codex refuses: no login, an API key, or a version without this
 * - `failed`: it may work the next time, as when there is no network
 */
export type CodexLimitsStatus = 'unread' | 'read' | 'off' | 'unavailable' | 'failed'

export interface CodexLimits {
  status: CodexLimitsStatus
  /** The last ones that came, which may be from before `status`. Null without any, and when `off`. */
  limits: AgentLimits | null
}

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

/**
 * In `updating` another engine takes the place of this one. The sessions are
 * still there, and what is asked or typed waits. If they end with the engine,
 * `connecting` follows.
 */
export type ConnectionStatus = 'connecting' | 'connected' | 'updating' | 'lost'

/** Of putting a version that is installed to use. */
export interface UpdateState {
  /** The window or the engine is still from another version. */
  available: boolean
  /** Why the last attempt did not work. */
  failure: string | null
}

/** What `updateApp` answers with, having done nothing, if sessions would end that nobody agreed to end. */
export const SESSIONS_RUNNING = 'sessions_running'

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
  /**
   * The sessions of each project that the person put in order: a service by its id, and
   * another session by when it was created, which no restart of the engine gives again.
   */
  order?: Record<string, string[]>
  /** The area on screen. Null or missing: all of them. */
  area?: string | null
  /** The last project used in each area. */
  areaProjects?: Record<string, string>
}

/** One that Claude Code keeps, and that a session can go on with. */
export interface Conversation {
  id: string
  projectId: string
  title: string
  /** When something was last said, in milliseconds since the Unix epoch. */
  at: number
}

export interface NewSession {
  projectId: string
  kind: OpenKind
  cols: number
  rows: number
  /** The id of a conversation. Only of Claude Code, and for an engine that can resume. */
  resume?: string
  /** The same. Without it, the one of the kind. */
  title?: string
}

export interface AreaChange {
  name: string
  /** The name of the area to change. Without it, the area is a new one. */
  previous?: string
  /** All the projects of the area, by id. Without any, there is no area. */
  projects: string[]
}

/** Both are only for an engine that sends them. */
export interface ServicePlace {
  folder?: string
  port?: number | null
}

export interface EnvironmentChange {
  /** Of the one to change. Without it, it is a new one. */
  id?: string
  name: string
  items: EnvironmentItem[]
}

export interface AdoptedServer {
  /** Of what was detected. */
  id: string
  name: string
  command: string
  folder: string
  port: number | null
}

export interface TermoApi {
  platform: Platform
  state(): Promise<Result<EngineSnapshot>>
  /**
   * Opens the folder picker; the value is null if it is cancelled. The area is
   * for a project that is not there yet, and only for an engine that has areas.
   */
  addProject(area?: string): Promise<Result<Project | null>>
  removeProject(id: string): Promise<Result<void>>
  /** Only for an engine that has areas. */
  setArea(change: AreaChange): Promise<Result<void>>
  createSession(p: NewSession): Promise<Result<Session>>
  /** Those of the projects, from the newest to the oldest. Read from the files of Claude Code at each call. */
  conversations(): Promise<Result<Conversation[]>>
  renameSession(id: number, title: string): Promise<Result<Session>>
  /** Null takes it away. Only for an engine that has colors. */
  colorSession(id: number, color: Color | null): Promise<Result<Session>>
  closeSession(id: number): Promise<Result<void>>
  /** It does not start by itself. */
  addService(p: { projectId: string; name: string; command: string } & ServicePlace): Promise<Result<Service>>
  /** The command is for the next time that it starts. What is left out stays as it is. */
  updateService(p: { id: string; name: string; command: string } & ServicePlace): Promise<Result<Service>>
  /** Refused while it runs. */
  removeService(id: string): Promise<Result<void>>
  /**
   * The value is the session that it has from then on, in the place of the one
   * that ended, if any. The code is `service_stopped` if a stop came first.
   */
  startService(p: { id: string; cols: number; rows: number }): Promise<Result<Session>>
  /** The same, after it ends, which may take more than 10 s. */
  restartService(p: { id: string; cols: number; rows: number }): Promise<Result<Session>>
  /** Answered before it ends. */
  stopService(id: string): Promise<Result<void>>
  /** Answered once Docker is done, as what follows. The code is `docker_failed` if it refuses. */
  startContainer(id: string): Promise<Result<void>>
  /** It deletes nothing. */
  stopContainer(id: string): Promise<Result<void>>
  restartContainer(id: string): Promise<Result<void>>
  /** The value is a session to attach to within 10 s. It is gone once nobody is attached. */
  openContainerLogs(p: { id: string; cols: number; rows: number }): Promise<Result<Session>>
  /** All those of Compose, whatever the settings are. The code is `docker_failed` if Docker does not answer. */
  listContainers(): Promise<Result<Container[]>>
  /** The code is `environment_busy` while it starts or stops, as in what follows. */
  setEnvironment(change: EnvironmentChange): Promise<Result<Environment>>
  /** What is in it stays, and goes on running. */
  removeEnvironment(id: string): Promise<Result<void>>
  /** Only what does not run. Answered at once, as the next one: the rest comes as events. */
  startEnvironment(id: string): Promise<Result<void>>
  stopEnvironment(id: string): Promise<Result<void>>
  /**
   * The code is `request_changed` if it is not what the engine showed any more, and
   * `not_found` if nobody waits for it. What it starts comes as events. The revision is
   * that of what the person saw.
   */
  answerRequest(id: string, accept: boolean, revision: string): Promise<Result<void>>
  /** Answered once it ended, which may take 20 s, as the next one. The code is `stop_failed` if it does not. */
  stopDetected(id: string): Promise<Result<void>>
  /**
   * Stops it, and starts a service in its place. The folder is the whole path, in a project.
   * With the code `port_in_use` it was stopped, and there is no service.
   */
  adoptDetected(p: AdoptedServer): Promise<Result<Service>>
  /** To get `monitor.sample`, also from the engines to come, until it is turned off. */
  watchMonitor(on: boolean): Promise<Result<void>>
  setSettings(settings: Settings): Promise<Result<Settings>>
  /** Runs commands of both agents, each in a login shell: not to be called all the time. */
  pluginStates(): Promise<Result<PluginStates>>
  /** Also updates it. */
  installPlugin(name: PluginName): Promise<Result<void>>
  removePlugin(name: PluginName): Promise<Result<void>>
  /** What is known now, without asking Codex. Those of Claude Code come from the engine. */
  codexLimits(): Promise<Result<CodexLimits>>
  /** Asks Codex, at most once a minute: sooner than that, it waits. The answer goes to `onCodexLimits`. */
  refreshCodexLimits(): void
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
  /**
   * Uses the version that is installed. The window is replaced too, if it has to
   * be. `endSessions`: the person knows that the ones running will end.
   */
  updateApp(endSessions: boolean): Promise<Result<void>>
  onEvent(cb: (e: DaemonEvent) => void): () => void
  onOutput(cb: (id: number, offset: number, data: Uint8Array) => void): () => void
  onConnection(cb: (s: ConnectionStatus) => void): () => void
  /** Now, if it is known, and after each change. */
  onUpdateState(cb: (state: UpdateState) => void): () => void
  /** The first notice from the plugin of an agent, since its state was last asked for. */
  onPluginActive(cb: (agent: AgentName) => void): () => void
  /** After each time that Codex was asked. */
  onCodexLimits(cb: (limits: CodexLimits) => void): () => void
  /** A click on a notification, even one from before the page was there. */
  onOpenSession(cb: (id: number) => void): () => void
}

export const channels = {
  // Requests with an answer.
  state: 'termo:state',
  addProject: 'termo:add-project',
  removeProject: 'termo:remove-project',
  setArea: 'termo:set-area',
  createSession: 'termo:create-session',
  conversations: 'termo:conversations',
  renameSession: 'termo:rename-session',
  colorSession: 'termo:color-session',
  closeSession: 'termo:close-session',
  addService: 'termo:add-service',
  updateService: 'termo:update-service',
  removeService: 'termo:remove-service',
  startService: 'termo:start-service',
  restartService: 'termo:restart-service',
  stopService: 'termo:stop-service',
  startContainer: 'termo:start-container',
  stopContainer: 'termo:stop-container',
  restartContainer: 'termo:restart-container',
  openContainerLogs: 'termo:open-container-logs',
  listContainers: 'termo:list-containers',
  setEnvironment: 'termo:set-environment',
  removeEnvironment: 'termo:remove-environment',
  startEnvironment: 'termo:start-environment',
  stopEnvironment: 'termo:stop-environment',
  answerRequest: 'termo:answer-request',
  stopDetected: 'termo:stop-detected',
  adoptDetected: 'termo:adopt-detected',
  watchMonitor: 'termo:watch-monitor',
  attach: 'termo:attach',
  loadLayout: 'termo:load-layout',
  paste: 'termo:paste',
  restartDaemon: 'termo:restart-daemon',
  connectionStatus: 'termo:connection-status',
  requestedSession: 'termo:requested-session',
  setSettings: 'termo:set-settings',
  pluginStates: 'termo:plugin-states',
  installPlugin: 'termo:install-plugin',
  removePlugin: 'termo:remove-plugin',
  codexLimits: 'termo:codex-limits',
  update: 'termo:update',
  updateState: 'termo:update-state',
  // Fire and forget.
  refreshCodexLimits: 'termo:refresh-codex-limits',
  openedSession: 'termo:opened-session',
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
  updateChanged: 'termo:update-changed',
  pluginActive: 'termo:plugin-active',
  codexLimitsRead: 'termo:codex-limits-read',
  /** Without the id, which the page asks for: one that is loading would miss it. */
  openSession: 'termo:open-session'
} as const
