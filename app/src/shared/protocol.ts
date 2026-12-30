// The engine protocol, as described in docs/plans/plano-da-entrega-1.md.

export const PROTOCOL_VERSION = 1

/** Largest value accepted in the length prefix (type byte plus payload). */
export const MAX_FRAME_LEN = 8 * 1024 * 1024

/** `logs` are those of a container. Only who asked for them, or sees them, knows about such a session. */
export type SessionKind = 'shell' | 'claude' | 'codex' | 'service' | 'logs'

/** The ones that are opened by themselves. A service has a session when it starts. */
export type OpenKind = Exclude<SessionKind, 'service' | 'logs'>

export type AgentName = Exclude<OpenKind, 'shell'>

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

/** One of the periods in which an agent limits how much it can be used. */
export interface LimitWindow {
  /** How long it is, if known. */
  minutes: number | null
  /** The name that the agent gives it, such as `five_hour` or `primary`. */
  kind: string
  /** May pass 100. */
  percentUsed: number
  /** In milliseconds since the Unix epoch. */
  resetsAt: number | null
}

export interface AgentLimits {
  agent: AgentName
  /** Only those that the plan has. */
  windows: LimitWindow[]
  /** In milliseconds since the Unix epoch. */
  readAt: number
}

export interface Settings {
  /** Run Codex without the server that all the terminals share. */
  codexOwnProcess: boolean
  /** Show what was not started here, and let the agents create services. An engine from before it does not send it. */
  autoServices?: boolean
}

/** What the person tells a session or a service apart by. */
export const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'] as const
export type Color = (typeof COLORS)[number]

export interface Project {
  id: string
  name: string
  path: string
  color: string
  /** Null without one. An engine from before there were areas does not send it. */
  area?: string | null
}

export interface Session {
  /** Null without one. An engine from before there were colors does not send it. */
  color?: Color | null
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
  /** Only of a service, as what follows. An engine from before them sends none of it. */
  serviceId?: string | null
  /** Still running, but asked to end. */
  stopping?: boolean
  /** It ended because it was asked to, or well by itself. Without this, it failed. */
  stopped?: boolean
  /** The one that the agent has open, by the id that the agent gives it. As old as `canResume`. */
  conversation?: string | null
}

/** A command of a project that can be started. While it runs, and until it starts again, it has one session. */
export interface Service {
  id: string
  projectId: string
  name: string
  command: string
  /** Where it runs, from the folder of the project. Empty for that one. An engine from before the environments sends neither this nor the port. */
  folder?: string
  /** Where it takes connections once it is ready. Null if it does not. */
  port?: number | null
  color?: Color | null
}

/** Services and containers, of any project, that start and stop together. */
export interface Environment {
  /** A service may have the same one. */
  id: string
  name: string
  items: EnvironmentItem[]
}

export type EnvironmentItem = {
  key: string
  /** The keys of those that have to be ready before. */
  needs: string[]
} & ItemTarget

export type ItemTarget =
  | { type: 'service'; serviceId: string }
  /** `files` may be relative to the folder. Without any, those that Compose reads by itself. */
  | { type: 'container'; folder: string; files: string[]; service: string }

/** `waiting` for what it needs, which did not start if it is `blocked`. */
export type ItemState = 'stopped' | 'waiting' | 'starting' | 'ready' | 'failed' | 'blocked'

export interface ItemProgress {
  key: string
  state: ItemState
  /** One line for the person, in any state. */
  detail: string | null
  /** Of some failures: `port_in_use`, `timeout` or `docker_failed`. `finished` if it had only to end, and did. */
  code?: string
  /** Only of a container: its id, or null if it does not exist. An engine from before this does not send it. */
  container?: string | null
}

/** How the items are, whatever started or stopped them. */
export interface EnvironmentProgress {
  /** Of the environment. */
  id: string
  phase: 'idle' | 'starting' | 'stopping'
  items: ItemProgress[]
}

/** What an agent asks to register and start, which only the person allows. One at a time for each session. */
export interface ServiceRequest {
  id: string
  sessionId: number
  /** Null if it did not come from an agent that is known. */
  agent: AgentName | null
  /** The name of the one that has the items, and that starts with all that it has. */
  environment: string | null
  environmentChange: RequestChange | null
  items: RequestedItem[]
  /** Folders that become projects. */
  newProjects: string[]
  /** What else is in the environment, and starts with it. */
  others: RequestedItem[]
  /** Another each time that any of the rest is. */
  revision: string
}

/** Against what is registered. */
export type RequestChange = 'new' | 'changed' | 'same'

export interface RequestedItem {
  type: 'service' | 'container'
  name: string
  /** The whole path, as in `previous`. */
  folder: string
  /** Null for a container. */
  command: string | null
  port: number | null
  /** Of Compose. Without any, those that it reads by itself. */
  files: string[]
  /** The names of others in the environment. */
  needs: string[]
  change: RequestChange
  /** Of one that changes. */
  previous?: { command: string | null; folder: string; port: number | null; files: string[]; needs: string[] }
  /** It is running, and is stopped to start with what changed. */
  restarts: boolean
}

/** A program that an agent left running out of its terminal, with a port open. */
export interface Detected {
  id: string
  /** Null once it is closed. */
  sessionId: number | null
  agent: AgentName | null
  projectId: string
  name: string
  /** As the system tells it, which may not be what was typed. Null if that is not known. */
  command: string | null
  /** What the program says that it is, only to be shown: it may be anything. */
  title: string
  /** The whole path. */
  folder: string
  ports: number[]
  stopping: boolean
}

/** How much a service uses, with all that it started. */
export interface Usage {
  /** Of its session. */
  id: number
  /** 100 is one core. */
  cpu: number
  /** In bytes. */
  memory: number
  /** TCP ports where it takes connections. */
  ports: number[]
}

/** One that Docker Compose created. */
export interface Container {
  /** The Compose project, the service and the number, which stay the same when it is created again. */
  id: string
  /** The closest project that has its folder. Without any, it is only here because of an environment. */
  projectId: string | null
  composeProject: string
  service: string
  folder: string
  files: string[]
  /** `exited` also if it never started. */
  state: 'running' | 'paused' | 'restarting' | 'exited'
  /** Null without a check. */
  health: 'starting' | 'healthy' | 'unhealthy' | null
  exitCode: number | null
  /** On this computer. */
  ports: number[]
}

/** Of a container, or of what was detected. */
export interface ContainerUsage {
  id: string
  /** As in `Usage`. */
  cpu: number
  memory: number
}

export interface MonitorSample {
  /** `cpu` is a percentage of all of it, and the memory is in bytes. */
  machine: { cpu: number; memoryUsed: number; memoryTotal: number }
  /** Only the services that run. */
  sessions: Usage[]
  /** Only those that run. An engine from before there were containers does not send it. */
  containers?: ContainerUsage[]
  /** The same. */
  detected?: ContainerUsage[]
}

/** What `state` answers. */
export interface EngineSnapshot {
  projects: Project[]
  sessions: Session[]
  /** An engine from before an update does not send it. */
  settings?: Settings
  /** What the plugins told. Not of Codex, and not from an engine from before an update. */
  limits?: AgentLimits[]
  /** An engine from before there were services does not send it. */
  services?: Service[]
  /** Those to show, which the settings decide. An engine from before them does not send it. */
  containers?: Container[]
  /** An engine from before them does not send them. */
  environments?: Environment[]
  /** One for each environment. */
  environmentProgress?: EnvironmentProgress[]
  /** Those that wait for the person. An engine from before them does not send them, nor the next. */
  requests?: ServiceRequest[]
  detected?: Detected[]
  /** A session can go on with a conversation. An engine from before that does not send it. */
  canResume?: boolean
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
  /** All of them. */
  | { event: 'limits.updated'; data: { limits: AgentLimits[] } }
  /** All of them. */
  | { event: 'services.updated'; data: { services: Service[] } }
  /** All of them. */
  | { event: 'containers.updated'; data: { containers: Container[] } }
  /** All of them. */
  | { event: 'environments.updated'; data: { environments: Environment[] } }
  /** Of a single one. */
  | { event: 'environment.progress'; data: EnvironmentProgress }
  /** All of them. One with the same id may have changed. */
  | { event: 'requests.updated'; data: { requests: ServiceRequest[] } }
  /** All of them. */
  | { event: 'detected.updated'; data: { detected: Detected[] } }
  /** Every 2 s, only to who asked for it. */
  | { event: 'monitor.sample'; data: MonitorSample }
  /**
   * Only to a client attached to it that fell behind: the next output starts at
   * `offset`, with the modes that `prelude` sets.
   */
  | { event: 'session.skipped'; data: { id: number; offset: number; prelude: string } }
