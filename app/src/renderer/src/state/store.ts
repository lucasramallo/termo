// What the window shows. The engine owns projects and sessions: they only
// change here through its events. The rest is the layout and passing UI state.

import { createContext, useContext, useSyncExternalStore } from 'react'
import type {
  Color,
  AgentLimits,
  AgentName,
  AgentStatus,
  AreaChange,
  CodexLimits,
  ConnectionStatus,
  Container,
  Conversation,
  DaemonEvent,
  Detected,
  Environment,
  EnvironmentItem,
  EnvironmentProgress,
  Layout,
  NewSession,
  OpenKind,
  PluginName,
  PluginStates,
  Project,
  Result,
  Service,
  ServicePlace,
  ServiceRequest,
  Session,
  Settings,
  TermoApi,
  UpdateState
} from '../../../shared/api'
import { SESSIONS_RUNNING } from '../../../shared/api'
import { areaExists, areaProblem, followRename, inArea, knowsAreas, lastProject, newNameOf } from './areas'
import { nextWaiting } from './attention'
import { type ContainerLog, createContainerLogs } from './container-logs'
import { type ContainerVerb, containersOf, isActive as isContainerActive } from './containers'
import { environmentProblem } from './environment-draft'
import { environmentsOf, environmentsWith, progressOf, takesPart, viewsOf } from './environments'
import { createMonitor } from './monitor'
import {
  clampSplit,
  DEFAULT_SPLIT,
  type Direction,
  hideSession,
  neighbour,
  paneToward,
  pruneLayout,
  showSession,
  swapPanes
} from './panes'
import { sessionWith } from './history'
import { folderOf, keepSame, placeOfServices, requestOf } from './requests'
import { readPlace, serviceProblem, servicesOf, sessionOf, type TypedPlace } from './services'

const SAVE_DELAY_MS = 300
const TOAST_MS = 6000
/** A click on a service this soon after another belongs to the same one: a double click at most. */
const QUICK_MS = 500
/** The same for one that the system counts as a double click, which the person may have made slower. */
const REPEATED_MS = 2000
/** For the news of what was done to a container, after the answer. If it ends at once, there may be none. */
const NEWS_MS = 2000
/** Until a terminal is attached and tells its own. */
const INITIAL_SIZE = { cols: 80, rows: 24 }
/** The most that the engine takes. */
const MAX_TITLE = 80
const NO_PROJECT = 'Adicione um projeto antes de abrir uma sessão.'

export type DialogState =
  /** `service` starts with that kind chosen. */
  | { type: 'new-session'; projectId: string; service: boolean }
  | { type: 'close-session'; id: number }
  | { type: 'edit-service'; id: string }
  /** It is running, or in an environment. */
  | { type: 'remove-service'; id: string }
  /** A new one if `id` is null. */
  | { type: 'environment'; id: string | null }
  | { type: 'remove-environment'; id: string }
  /** It leaves the environment `id`, and nothing else happens to it. */
  | { type: 'remove-item'; id: string; key: string }
  | { type: 'remove-project'; id: string }
  /** As it is shown, which stays while the engine works on the answer. `changed` since it was opened. */
  | { type: 'request'; request: ServiceRequest; changed: boolean }
  /** What was detected becomes a service. As it was when the dialog opened. */
  | { type: 'adopt'; server: Detected }
  /** A new one if `area` is null, with `projectId` already in it, if given. `opening` is another each time. */
  | { type: 'area'; area: string | null; projectId: string | null; opening: number }
  | { type: 'settings' }
  | { type: 'search' }
  | { type: 'shortcuts' }
  /** The update ends the sessions that are running. */
  | { type: 'update' }

/** Something that an agent did in a session that is not in front of the person. */
export interface Alert {
  key: number
  /** Of the session. */
  id: number
  status: AgentStatus
}

/** What Termo installs in the agents. */
export interface Plugins {
  /** Null until asked for. */
  states: PluginStates | null
  checking: boolean
  /** Why the states are not known. */
  failure: string | null
  /** What is being done with each one, until its new state is known. */
  running: Partial<Record<PluginName, 'install' | 'remove'>>
  /** What went wrong the last time, for each one. */
  errors: Partial<Record<PluginName, { action: 'install' | 'remove'; message: string }>>
}

interface EngineState {
  projects: Project[]
  sessions: Session[]
  settings: Settings
  /** Null for an engine from before there were services. */
  services: Service[] | null
  /** Those to show. Empty also for an engine that does not know them. */
  containers: Container[]
  /** Null for an engine from before them, and where they do not work. */
  environments: Environment[] | null
  /** One for each environment, though it may come after it. */
  environmentProgress: EnvironmentProgress[]
  /** What the agents wait for the person to allow. One that did not change is the same object. */
  requests: ServiceRequest[]
  /** What the agents left running. Both are empty for an engine from before them. */
  detected: Detected[]
  /** The engine keeps the folder and the port of a service. */
  knowsPlaces: boolean
  /** Of Claude Code. Null for an engine from before there were limits. */
  limits: AgentLimits[] | null
  /** A session can go on with a conversation. */
  canResume: boolean
}

export interface State extends EngineState {
  /** `failed` is a first connection that did not work; `lost`, an engine that is gone. */
  phase: 'connecting' | 'failed' | 'ready' | 'lost'
  /** Why, in `failed`. */
  failure: string
  restarting: boolean
  /** In `lost`: the engine did not come back from an update. Its sessions may still be there. */
  lostInUpdate: boolean
  update: UpdateState
  /** Since the click until there is an answer, or while another engine takes the place of this one. */
  updating: boolean
  /** `now` is the screen with the agents of every project, and `monitor` the one with what they use. `history` has the conversations to go back to. */
  view: 'project' | 'now' | 'monitor' | 'history'
  /** As they were when the Histórico was opened. Null until they are read. */
  conversations: Conversation[] | null
  /** They come from Codex itself, and not from the engine. */
  codexLimits: CodexLimits
  /** Projects that show their Painel in the place of the terminals. */
  panels: string[]
  /** The service or the container whose log each project shows, if one was chosen. */
  logs: Partial<Record<string, string>>
  /** Services asked to start here, until there is an answer. */
  starting: string[]
  /** What is being done to each container, until it is known to be done. */
  acting: Partial<Record<string, { verb: ContainerVerb }>>
  /** What was asked to each environment, until it is known to be doing it. */
  asked: Partial<Record<string, { how: 'start' | 'stop' }>>
  /** The request whose answer is on its way. */
  answering: string | null
  /** What was detected and is being stopped here, to become a service or not. */
  ending: string[]
  /** The environment to bring into sight, until it is. */
  sought: string | null
  /** Of the container that the Painel shows, if it is one. */
  containerLog: ContainerLog | null
  nowGroup: 'status' | 'project'
  /** False for an engine from before the settings, which knows no status either. */
  canSaveSettings: boolean
  /** Why the last change was not saved, and of what. */
  settingsFailure: { setting: keyof Settings; message: string } | null
  plugins: Plugins
  layout: Layout
  /** Read it through `focusedPane`: it may not be in the current project. */
  focusedId: number | null
  /** Only the focused pane is on screen. */
  maximized: boolean
  dialog: DialogState | null
  toast: { id: number; text: string } | null
  /** From the oldest to the newest, one for each session at most. */
  alerts: Alert[]
  /** How many sessions were asked for and are on their way. */
  creating: number
  /** Grows when the focus should go to the terminal of the focused pane. */
  focusRequest: number
  /** Grows when the name of the focused pane should turn into a field. */
  renameRequest: number
  /** Grows when the list of areas should open. */
  areasRequest: number
  /** The window has the focus and its page is visible. */
  windowActive: boolean
}

/** Of the engine, also when it is from before they existed. */
const defaultSettings: Settings = { codexOwnProcess: true }

const initial: State = {
  phase: 'connecting',
  failure: '',
  restarting: false,
  lostInUpdate: false,
  update: { available: false, failure: null },
  updating: false,
  view: 'project',
  conversations: null,
  codexLimits: { status: 'unread', limits: null },
  panels: [],
  logs: {},
  starting: [],
  acting: {},
  asked: {},
  answering: null,
  ending: [],
  sought: null,
  containerLog: null,
  nowGroup: 'status',
  canSaveSettings: false,
  settingsFailure: null,
  plugins: { states: null, checking: false, failure: null, running: {}, errors: {} },
  projects: [],
  sessions: [],
  settings: defaultSettings,
  services: null,
  containers: [],
  environments: null,
  environmentProgress: [],
  requests: [],
  detected: [],
  knowsPlaces: false,
  limits: null,
  canResume: false,
  layout: { version: 1, projectId: null, open: [], panes: {}, split: DEFAULT_SPLIT },
  focusedId: null,
  maximized: false,
  dialog: null,
  toast: null,
  alerts: [],
  creating: 0,
  focusRequest: 0,
  renameRequest: 0,
  areasRequest: 0,
  windowActive: false
}

export const currentProject = (state: State): Project | undefined =>
  state.projects.find(({ id }) => id === state.layout.projectId)

const panesOf = (layout: Layout): number[] => layout.panes[layout.projectId ?? ''] ?? []

/** The ones of the area on screen, or all of them. */
export const shownProjects = ({ projects, layout }: State): Project[] => inArea(projects, layout.area)

const orderKey = ({ serviceId, createdAt }: Session): string => serviceId ?? String(createdAt)

/** As the person put them. The ones that were never moved come after, as they were created. */
export function sessionsOf({ sessions, layout }: State, projectId: string | null): Session[] {
  const order = layout.order?.[projectId ?? ''] ?? []
  const rank = (session: Session) => {
    const at = order.indexOf(orderKey(session))
    return at === -1 ? order.length : at
  }
  return sessions.filter((session) => session.projectId === projectId).sort((a, b) => rank(a) - rank(b))
}

/** Sessions in the grid of the current project, in order. */
export const currentPanes = (state: State): number[] => panesOf(state.layout)

export function focusedPane(state: State): number | null {
  const panes = currentPanes(state)
  return panes.find((id) => id === state.focusedId) ?? panes[0] ?? null
}

/** The current project has its Painel open, though Agora or the Monitor may be over it. */
export const showsPanel = ({ services, panels, layout }: State): boolean =>
  services !== null && layout.projectId !== null && panels.includes(layout.projectId)

/** The panes are on screen, and not another screen or a Painel. */
export const showsPanes = (state: State): boolean => state.view === 'project' && !showsPanel(state)

/** All that the Painel of the current project has: its own first, and then what is in its environments. */
function inPanel(state: State): { services: Service[]; containers: Container[] } {
  const { projectId } = state.layout
  const items = environmentsOf(state, projectId).flatMap(({ items }) => items)
  return {
    services: [...servicesOf(state.services, projectId), ...items.flatMap(({ service }) => service ?? [])],
    containers: [...containersOf(state.containers, projectId), ...items.flatMap(({ container }) => container ?? [])]
  }
}

const chosenLog = ({ logs, layout }: State) => logs[layout.projectId ?? '']

/** The service whose log the Painel of the current project shows. */
export function loggedService(state: State): Service | undefined {
  const { services, containers } = inPanel(state)
  const chosen = chosenLog(state)
  if (containers.some(({ id }) => id === chosen)) return undefined
  return services.find(({ id }) => id === chosen) ?? services[0]
}

/** The same, if it is a container. Never both. */
export function loggedContainer(state: State): Container | undefined {
  const { services, containers } = inPanel(state)
  const chosen = chosenLog(state)
  return containers.find(({ id }) => id === chosen) ?? (services.length === 0 ? containers[0] : undefined)
}

/**
 * The session of a service whose terminal is in the Painel as a log. A session has only one
 * size and one place in the window, so its pane is without it meanwhile.
 */
export function loggedSession(state: State): number | null {
  const service = showsPanel(state) ? loggedService(state) : undefined
  return (service && sessionOf(state.sessions, service.id)?.id) ?? null
}

/** The session in front of the person, whose news they see as they happen. */
export function viewedSession(state: State): number | null {
  return state.windowActive && state.phase === 'ready' && showsPanes(state) ? focusedPane(state) : null
}

/** Taking the same event twice changes nothing. */
function applyEvent(engine: EngineState, { event, data }: DaemonEvent): EngineState {
  const { projects, sessions } = engine
  const upsert = <T extends { id: unknown }>(list: T[], item: T) =>
    list.some(({ id }) => id === item.id) ? list.map((old) => (old.id === item.id ? item : old)) : [...list, item]
  switch (event) {
    case 'project.added':
      return { ...engine, projects: upsert(projects, data) }
    case 'projects.updated':
      return { ...engine, projects: data.projects }
    case 'project.removed':
      return {
        ...engine,
        projects: projects.filter(({ id }) => id !== data.id),
        sessions: sessions.filter(({ projectId }) => projectId !== data.id)
      }
    case 'session.created':
    case 'session.updated':
      // Only for who shows them.
      if (data.kind === 'logs') return engine
      return { ...engine, sessions: upsert(sessions, data) }
    case 'session.closed':
      return { ...engine, sessions: sessions.filter(({ id }) => id !== data.id) }
    case 'settings.updated':
      return { ...engine, settings: data }
    case 'services.updated':
      return { ...engine, services: data.services }
    case 'containers.updated':
      return { ...engine, containers: data.containers }
    case 'environments.updated': {
      const exists = ({ id }: { id: string }) => data.environments.some((other) => other.id === id)
      const environmentProgress = engine.environmentProgress.filter(exists)
      return { ...engine, environments: data.environments, environmentProgress, knowsPlaces: true }
    }
    case 'environment.progress':
      return { ...engine, environmentProgress: upsert(engine.environmentProgress, data) }
    case 'requests.updated':
      return { ...engine, requests: keepSame(engine.requests, data.requests) }
    case 'detected.updated':
      return { ...engine, detected: data.detected }
    case 'limits.updated':
      return { ...engine, limits: data.limits }
    default:
      // For the terminals, for the notifications, or from a newer engine.
      return engine
  }
}

function targetExists(dialog: DialogState, { projects, sessions, services, environments }: EngineState): boolean {
  if (dialog.type === 'settings' || dialog.type === 'search' || dialog.type === 'shortcuts') return true
  if (dialog.type === 'update') return true
  // Closed by what happens to them, which is told.
  if (dialog.type === 'request' || dialog.type === 'adopt') return true
  if (dialog.type === 'area') return dialog.area === null ? knowsAreas(projects) : areaExists(projects, dialog.area)
  if (dialog.type === 'close-session') return sessions.some(({ id }) => id === dialog.id)
  if (dialog.type === 'edit-service' || dialog.type === 'remove-service') {
    return services?.some(({ id }) => id === dialog.id) ?? false
  }
  if (dialog.type === 'environment' || dialog.type === 'remove-environment') {
    return environments !== null && (dialog.id === null || environments.some(({ id }) => id === dialog.id))
  }
  if (dialog.type === 'remove-item') {
    const environment = environments?.find(({ id }) => id === dialog.id)
    return environment?.items.some(({ key }) => key === dialog.key) ?? false
  }
  const projectId = dialog.type === 'new-session' ? dialog.projectId : dialog.id
  return projects.some(({ id }) => id === projectId)
}

/** It starts or stops, and cannot be changed meanwhile. */
export const isBusy = (state: Pick<State, 'asked' | 'environmentProgress'>, id: string): boolean =>
  state.asked[id] !== undefined || (progressOf(state, id)?.phase ?? 'idle') !== 'idle'

export type Store = ReturnType<typeof createStore>

export function createStore(api: TermoApi) {
  let state = initial
  const monitor = createMonitor(api)
  const listeners = new Set<() => void>()
  let stops: (() => void)[] = []

  /** The load under way, and the events that arrived during it. */
  let loading: Promise<void> | undefined
  let early: DaemonEvent[] = []

  /** Sessions created here that no terminal attached to yet. */
  const unseen = new Set<number>()

  /** Sessions that had the focus, from the last one. */
  let used: number[] = []

  /** By service, the session that ended and that another is about to replace. */
  const replaced = new Map<string, number>()
  /** Sessions that an event brought or took away while one was starting. */
  const told = new Set<number>()
  /** When each service was last clicked, wherever that was. */
  const pressed = new Map<string, number>()
  /** Services being removed here. */
  const removing = new Set<string>()
  /** Those detected that ended for a service that there is not. */
  const stopped = new Set<string>()
  /** What waits for the state to be some way. */
  const waits = new Set<{ until: () => boolean; done: () => void }>()

  /** Those told to the engine as seen that are still unread here. */
  const reported = new Set<number>()
  /** The click on the update has no answer yet. */
  let askedToUpdate = false
  /** Another engine is taking the place of this one. */
  let replacing = false
  /** To be opened once there is a state. */
  let requested: number | undefined

  const logs = createContainerLogs({
    target: () => (state.phase === 'ready' && showsPanel(state) ? loggedContainer(state) : undefined),
    onScreen: () => state.view === 'project',
    // The size that the last one had, which is that of the same place.
    open: (id) => {
      const { cols, rows } = state.containerLog?.session ?? INITIAL_SIZE
      return api.openContainerLogs({ id, cols, rows })
    },
    close: (session) => void api.closeSession(session),
    show: (containerLog) => set({ containerLog })
  })

  let layoutLoaded = false
  /** The saved panes hold ids of an engine that is gone. */
  let panesAreStale = false
  let savedLayout = ''
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let toasts = 0
  let alertKeys = 0
  let openings = 0

  /** The last question about the plugins: the answers to others are old. */
  let check: Promise<void> | undefined
  let savingSettings = false
  /** Agents that gave a notice since then. */
  const noticed = new Set<AgentName>()

  function set(change: Partial<State>): void {
    const before = state
    state = { ...state, ...change }
    // With a single pane there is nothing to come back to.
    if (state.maximized && currentPanes(state).length < 2) state.maximized = false
    // Seen, answered, or gone.
    const viewed = viewedSession(state)
    const stands = ({ id, status }: Alert) =>
      id !== viewed && state.sessions.some((other) => other.id === id && other.unread && other.agent?.status === status)
    if (!state.alerts.every(stands)) state.alerts = state.alerts.filter(stands)
    rememberUsed()
    rememberProject()
    if (layoutLoaded && state.layout !== before.layout) {
      clearTimeout(saveTimer)
      saveTimer = setTimeout(saveNow, SAVE_DELAY_MS)
    }
    for (const listener of listeners) listener()
    reportSeen()
    logs.update()
    for (const wait of [...waits]) {
      if (!wait.until()) continue
      waits.delete(wait)
      wait.done()
    }
  }

  const waitUntil = (until: () => boolean) =>
    until() ? Promise.resolve() : new Promise<void>((done) => void waits.add({ until, done }))

  /** The same, but not for longer than this. */
  const waitAtMost = (ms: number, until: () => boolean) =>
    new Promise<void>((resolve) => {
      if (until()) return resolve()
      const wait = {
        until,
        done: () => {
          clearTimeout(timer)
          resolve()
        }
      }
      const timer = setTimeout(() => {
        waits.delete(wait)
        resolve()
      }, ms)
      waits.add(wait)
    })

  function rememberUsed(): void {
    const id = state.phase === 'ready' && showsPanes(state) ? focusedPane(state) : null
    if (id === null || id === used[0]) return
    used = [id, ...used.filter((other) => other !== id && state.sessions.some((session) => session.id === other))]
  }

  /** To come back to it with its area. */
  function rememberProject(): void {
    const { layout } = state
    const project = currentProject(state)
    if (state.phase !== 'ready' || project?.area == null || lastProject(layout, project.area) === project.id) return
    state.layout = { ...layout, areaProjects: { ...layout.areaProjects, [project.area]: project.id } }
  }

  /** Tells the engine once for each time that a session calls for attention. */
  function reportSeen(): void {
    for (const id of reported) {
      if (!state.sessions.some((session) => session.id === id && session.unread)) reported.delete(id)
    }
    const viewed = viewedSession(state)
    if (viewed === null || reported.has(viewed)) return
    if (!state.sessions.some(({ id, unread }) => id === viewed && unread)) return
    reported.add(viewed)
    api.seen(viewed)
  }

  function saveNow(): void {
    clearTimeout(saveTimer)
    const text = JSON.stringify(state.layout)
    if (!layoutLoaded || text === savedLayout) return
    savedLayout = text
    api.saveLayout(state.layout)
  }

  function say(text: string): void {
    clearTimeout(toastTimer)
    toasts += 1
    set({ toast: { id: toasts, text } })
    toastTimer = setTimeout(() => set({ toast: null }), TOAST_MS)
  }

  /** The value of a request, or undefined after telling the person what went wrong. */
  /** Conversations on their way to a session. */
  const resuming = new Set<string>()

  async function ask<T>(request: Promise<Result<T>>): Promise<{ value: T } | undefined> {
    const result = await request
    if (result.ok) return { value: result.value }
    say(result.message)
    return undefined
  }

  function fail(message: string): void {
    if (state.phase === 'lost') say(message)
    else set({ phase: 'failed', failure: message })
  }

  /** Loads the state of the engine, unless it is there or on its way. */
  function ensureLoaded(): Promise<void> {
    if (state.phase === 'ready') return Promise.resolve()
    if (loading) return loading
    early = []
    const run: Promise<void> = load(() => loading === run).finally(() => {
      if (loading === run) loading = undefined
    })
    loading = run
    return run
  }

  async function load(isCurrent: () => boolean): Promise<void> {
    const [result, saved] = await Promise.all([api.state(), layoutLoaded ? null : api.loadLayout()])
    if (!isCurrent()) return
    if (!result.ok) return fail(result.message)
    let engine: EngineState = {
      settings: defaultSettings,
      services: null,
      containers: [],
      environments: null,
      environmentProgress: [],
      requests: [],
      detected: [],
      knowsPlaces: result.value.environments !== undefined,
      limits: null,
      canResume: false,
      ...result.value
    }
    // The engine has none there, and refuses to make any.
    if (api.platform === 'win32') engine.environments = null
    let layout = saved ?? state.layout
    for (const event of early) {
      const next = applyEvent(engine, event)
      layout = followRename(layout, engine.projects, next.projects)
      engine = next
    }
    if (saved) savedLayout = JSON.stringify(saved)
    if (panesAreStale) layout = { ...layout, panes: {} }
    panesAreStale = false
    layoutLoaded = true
    const canSaveSettings = result.value.settings !== undefined
    set({ ...engine, canSaveSettings, layout: pruneLayout(layout, engine), phase: 'ready', failure: '' })
    if (requested !== undefined) openRequested(requested)
  }

  /** Without the engine, or with one that has no sessions yet. */
  function lose(phase: 'lost' | 'connecting' = 'lost'): void {
    loading = undefined
    panesAreStale = true
    // The next engine uses the same ids.
    unseen.clear()
    replaced.clear()
    told.clear()
    logs.forget()
    used = []
    requested = undefined
    set({
      phase,
      acting: {},
      asked: {},
      answering: null,
      ending: [],
      requests: [],
      detected: [],
      sought: null,
      containerLog: null,
      sessions: [],
      layout: { ...state.layout, panes: {} },
      focusedId: null,
      maximized: false,
      dialog: null
    })
  }

  function follow(status: ConnectionStatus): void {
    const wasReplacing = replacing
    replacing = status === 'updating'
    if (status === 'lost') {
      // Not again after a try that fails, which is not another loss.
      if (state.phase !== 'lost') set({ lostInUpdate: wasReplacing })
      lose()
    }
    // The sessions ended with the engine from before the update.
    else if (status === 'connecting' && wasReplacing) lose('connecting')
    set({ updating: replacing || askedToUpdate })
    // Nothing to load after an update that kept the sessions: what changed came as events.
    if (status === 'connected') void ensureLoaded()
  }

  /** From a notification. The session may be gone by now. */
  function openRequested(id: number): void {
    requested = undefined
    if (state.phase === 'connecting') requested = id
    if (!state.sessions.some((session) => session.id === id)) return
    set({ dialog: null })
    actions.showSession(id)
    // What the notification was about, which the person came for.
    const request = requestOf(state.requests, id)
    if (request) actions.openRequest(request.id)
  }

  function receive(event: DaemonEvent): void {
    if (loading) {
      early.push(event)
      return
    }
    // Without a load under way the state is still to be asked for.
    if (state.phase !== 'ready') return
    logs.receive(event)
    if (event.event === 'session.attention') {
      const { id, status } = event.data
      if (id === viewedSession(state) || !state.sessions.some((other) => other.id === id && other.unread)) return
      alertKeys += 1
      return set({ alerts: [...state.alerts.filter((alert) => alert.id !== id), { key: alertKeys, id, status }] })
    }
    if (isStarting() && (event.event === 'session.created' || event.event === 'session.closed')) {
      told.add(event.data.id)
    }
    if (event.event === 'session.closed') {
      unseen.delete(event.data.id)
      if (holdReplaced(event.data.id)) return
    }
    if (event.event === 'session.created' && event.data.serviceId != null && state.starting.includes(event.data.serviceId)) {
      unseen.add(event.data.id)
      if (takePlace(event.data, event.data.serviceId)) return
    }
    const engine = applyEvent(state, event)
    if (engine === state) return
    if (event.event === 'session.updated' || event.event === 'settings.updated') return set(engine)
    if (event.event === 'limits.updated' || event.event === 'containers.updated') return set(engine)
    if (event.event === 'requests.updated') return followRequests(engine)
    if (event.event === 'detected.updated') return followDetected(engine)
    if (event.event === 'environment.progress') {
      const before = progressOf(state, event.data.id)
      set(engine)
      return tellFailure(before, event.data)
    }

    const { projects, view, dialog } = state
    const followed = followRename(state.layout, projects, engine.projects)
    // In Agora and in the Monitor no project is on screen: the area stays, if it still exists, and not the project that left it.
    const { area: shown } = followed
    const stays = view !== 'project' && shown != null && areaExists(engine.projects, shown)
    const left = stays && inArea(engine.projects, shown).every(({ id }) => id !== followed.projectId)
    const layout = pruneLayout(left ? { ...followed, projectId: null } : followed, engine)
    const change: Partial<State> = { ...engine, layout }
    if (layout.projectId !== state.layout.projectId) Object.assign(change, { focusedId: null, maximized: false })
    if (event.event === 'session.closed' && event.data.id === focusedPane(state)) {
      change.focusedId = neighbour(currentPanes(state), event.data.id)
      change.maximized = false
    }
    if (dialog?.type === 'area' && dialog.area !== null) {
      const area = newNameOf(dialog.area, projects, engine.projects)
      if (area !== undefined) change.dialog = { ...dialog, area }
    }
    const target = change.dialog ?? dialog
    if (target && !targetExists(target, engine)) change.dialog = null
    set(change)
  }

  /**
   * A start takes the session that ended out just before the new one comes. What
   * showed it waits, or it would be gone in between.
   */
  function holdReplaced(id: number): boolean {
    const session = state.sessions.find((session) => session.id === id)
    if (session?.serviceId == null || session.status !== 'exited') return false
    if (!state.starting.includes(session.serviceId)) return false
    replaced.set(session.serviceId, id)
    return true
  }

  /** Puts the new session of a service wherever the one that ended was. */
  function takePlace(session: Session, serviceId: string): boolean {
    const old = replaced.get(serviceId)
    if (old === undefined) return false
    replaced.delete(serviceId)
    const follow = (id: number) => (id === old ? session.id : id)
    const { layout, focusedId, sessions } = state
    const panes = Object.fromEntries(Object.entries(layout.panes).map(([project, ids]) => [project, ids.map(follow)]))
    used = used.map(follow)
    set({
      sessions: sessions.map((other) => (other.id === old ? session : other)),
      layout: { ...layout, panes },
      focusedId: focusedId === null ? null : follow(focusedId)
    })
    return true
  }

  /** What went wrong with a start or a stop, for who is not looking at it. The rest stays where the environment is. */
  function tellFailure(before: EnvironmentProgress | undefined, now: EnvironmentProgress): void {
    if (now.phase !== 'idle' || before === undefined || before.phase === 'idle') return
    const environment = state.environments?.find(({ id }) => id === now.id)
    if (!environment) return
    const items = viewsOf(state, environment)
    const { projectId } = state.layout
    const inSight = state.view === 'project' && showsPanel(state) && projectId !== null && takesPart(items, projectId)
    if (state.view === 'monitor' || inSight) return
    const isStart = before.phase === 'starting'
    // One that had already failed by itself has nothing to do with a stop.
    const failed = items
      .filter(({ progress, active }) => progress?.state === 'failed' && (isStart || active))
      .map(({ name }) => name)
    if (failed.length === 0) return
    const what = isStart ? 'não iniciou por completo' : 'não parou por completo'
    const names = failed.length > 3 ? `${failed.slice(0, 3).join(', ')} e mais ${failed.length - 3}` : failed.join(', ')
    say(`O ambiente ${environment.name} ${what}. Falhou: ${names}.`)
  }

  const titleOf = (sessionId: number) => state.sessions.find(({ id }) => id === sessionId)?.title ?? 'uma sessão encerrada'

  /** The dialog always has what the engine would take as allowed. None opens by itself. */
  function followRequests({ requests }: EngineState): void {
    const { dialog, requests: before, answering } = state
    // Of an agent, its status calls for the person.
    const silent = requests.find(
      ({ id, agent, sessionId }) =>
        agent === null && before.every((other) => other.id !== id) && sessionId !== viewedSession(state)
    )
    if (dialog?.type !== 'request') set({ requests })
    else {
      const { request } = dialog
      const now = requests.find(({ id }) => id === request.id)
      // It may be out of the list only until the answer is done.
      if (!now && answering !== request.id) {
        set({ requests, dialog: null })
        return tellGone(request)
      }
      const isNew = now !== undefined && now !== request
      set({ requests, ...(isNew && { dialog: { type: 'request', request: now, changed: true } }) })
    }
    if (silent) say(`${titleOf(silent.sessionId)} pede para iniciar serviços.`)
  }

  function tellGone({ sessionId }: ServiceRequest): void {
    const title = titleOf(sessionId)
    if (requestOf(state.requests, sessionId)) say(`O pedido de ${title} foi trocado por outro.`)
    else say(`O pedido de ${title} não espera mais. Ele já foi respondido ou foi cancelado.`)
  }

  function followDetected({ detected }: EngineState): void {
    const { dialog } = state
    set({ detected })
    if (dialog?.type !== 'adopt') return
    const { id, name } = dialog.server
    if (detected.some((server) => server.id === id) || state.ending.includes(id) || stopped.has(id)) return
    set({ dialog: null })
    say(`${name} não está mais rodando.`)
  }

  /** Runs what stops one of those detected. */
  async function end<T>(id: string, request: () => Promise<Result<T>>): Promise<Result<T>> {
    set({ ending: [...state.ending, id] })
    const result = await request()
    if (!result.ok && result.code === 'port_in_use') stopped.add(id)
    set({ ending: state.ending.filter((other) => other !== id) })
    return result
  }

  /** The answer comes before the start or the stop shows. */
  async function askEnvironment(id: string, how: 'start' | 'stop'): Promise<void> {
    if (state.asked[id]) return
    const asked = { how }
    const before = progressOf(state, id)
    const goesOn = () => state.asked[id] === asked
    set({ asked: { ...state.asked, [id]: asked } })
    const result = await (how === 'start' ? api.startEnvironment(id) : api.stopEnvironment(id))
    if (result.ok) await waitAtMost(NEWS_MS, () => !goesOn() || progressOf(state, id) !== before)
    if (!goesOn()) return
    const { [id]: _, ...others } = state.asked
    set({ asked: others })
    if (!result.ok) say(result.message)
  }

  /** The place of a service for the engine, if it keeps it and there is one. */
  const readTyped = (typed: TypedPlace | undefined): ServicePlace | { problem: string } =>
    typed && state.knowsPlaces ? readPlace(typed) : {}

  const isStarting = () => state.starting.length > 0 || state.creating > 0

  /** The answer to a request may come before the events that it is about. */
  const untilTold = (session: number) =>
    waitUntil(
      () => state.phase !== 'ready' || told.has(session) || state.sessions.some((other) => other.id === session)
    )

  /** Starts a service, or starts it again. The value is its session. */
  async function launch(id: string, how: 'startService' | 'restartService'): Promise<number | undefined> {
    if (state.starting.includes(id)) return undefined
    // The size that it had, for the output not to be made for another one.
    const { cols, rows } = sessionOf(state.sessions, id) ?? INITIAL_SIZE
    set({ starting: [...state.starting, id] })
    const result = await api[how]({ id, cols, rows })
    if (result.ok) await untilTold(result.value.id)
    set({ starting: state.starting.filter((other) => other !== id) })
    if (!isStarting()) told.clear()
    const old = replaced.get(id)
    replaced.delete(id)
    // Nothing came in its place.
    if (old !== undefined) receive({ event: 'session.closed', data: { id: old } })
    if (result.ok) return result.value.id
    if (result.code !== 'service_stopped') say(result.message)
    return undefined
  }

  /** One thing at a time, which may take long: a program has 10 s to stop, or as many as its Compose file says. */
  async function act(id: string, verb: ContainerVerb): Promise<void> {
    if (state.acting[id]) return
    const action = { verb }
    // Not of another engine, or done by then.
    const goesOn = () => state.acting[id] === action
    const isDone = () => {
      const container = state.containers.find((container) => container.id === id)
      return !container || isContainerActive(container) === (verb !== 'stop')
    }
    set({ acting: { ...state.acting, [id]: action } })
    const result = await api[`${verb}Container`](id)
    if (result.ok) await waitAtMost(NEWS_MS, () => !goesOn() || isDone())
    if (!goesOn()) return
    const { [id]: _, ...acting } = state.acting
    set({ acting })
    if (!result.ok) say(result.message)
  }

  /** Shown at once, and undone if the engine does not save it. */
  async function saveSetting(setting: keyof Settings, value: boolean): Promise<void> {
    if (!state.canSaveSettings || savingSettings) return
    savingSettings = true
    const before = state.settings
    const settings: Settings = { ...before, [setting]: value }
    set({ settings, settingsFailure: null })
    const result = await api.setSettings(settings)
    savingSettings = false
    if (result.ok) return
    // Unless there is something newer.
    const failure = { setting, message: result.message }
    set({ settingsFailure: failure, ...(state.settings === settings && { settings: before }) })
  }

  const setPlugins = (change: Partial<Plugins>) => set({ plugins: { ...state.plugins, ...change } })

  /** An agent that gave a notice works, unless something else is to be done with its plugin. */
  function withNotices(states: PluginStates): PluginStates {
    const waiting = (agent: AgentName) => ['installed', 'needs-approval'].includes(states[agent])
    const active = [...noticed].filter(waiting).map((agent) => [agent, 'active'])
    return active.length > 0 ? { ...states, ...Object.fromEntries(active) } : states
  }

  function markActive(agent: AgentName): void {
    noticed.add(agent)
    const { states } = state.plugins
    if (!states) return
    const known = withNotices(states)
    if (known !== states) setPlugins({ states: known })
  }

  /** Done when the last question is answered, even if it is not this one. */
  function checkPlugins(): Promise<void> {
    noticed.clear()
    setPlugins({ checking: true, failure: null })
    const run: Promise<void> = api.pluginStates().then((result) => (run === check ? learnStates(result) : check))
    check = run
    return run
  }

  function learnStates(result: Result<PluginStates>): void {
    if (result.ok) setPlugins({ checking: false, states: withNotices(result.value) })
    else setPlugins({ checking: false, failure: result.message })
  }

  async function changePlugin(action: 'install' | 'remove', name: PluginName): Promise<void> {
    if (state.plugins.running[name]) return
    const { [name]: _, ...others } = state.plugins.errors
    setPlugins({ running: { ...state.plugins.running, [name]: action }, errors: others })
    const result = await (action === 'install' ? api.installPlugin(name) : api.removePlugin(name))
    await checkPlugins()
    const { states, errors } = state.plugins
    const { [name]: __, ...running } = state.plugins.running
    // It may have worked in the end, after the time was over for example.
    const now = states?.[name] ?? 'available'
    const worked = action === 'install' && ['installed', 'needs-approval', 'active'].includes(now)
    if (result.ok || worked) setPlugins({ running })
    else setPlugins({ running, errors: { ...errors, [name]: { action, message: result.message } } })
  }

  function setPanes(panes: number[], change: Partial<State> = {}): void {
    const { layout } = state
    if (layout.projectId === null) return
    set({ ...change, layout: { ...layout, panes: { ...layout.panes, [layout.projectId]: panes } } })
  }

  const requestFocus = () => ({ focusRequest: state.focusRequest + 1 })

  /** What changes for a project to be on screen, with its area if it is not in the one on screen. */
  function inProject(id: string): Partial<State> & Pick<State, 'layout'> {
    const { layout } = state
    const open = layout.open.includes(id) ? layout.open : [...layout.open, id]
    const outside = shownProjects(state).every((project) => project.id !== id)
    const area = state.projects.find((project) => project.id === id)?.area ?? null
    return {
      view: 'project',
      layout: { ...layout, projectId: id, open, ...(outside && { area }) },
      ...(id !== layout.projectId && { focusedId: null, maximized: false })
    }
  }

  /** The problem is null if it was saved, or if the dialog that asked is not there any more to tell it. */
  async function changeArea(change: AreaChange): Promise<{ saved: boolean; problem: string | null }> {
    const openingOf = ({ dialog }: State) => (dialog?.type === 'area' ? dialog.opening : null)
    const asked = openingOf(state)
    const result = await api.setArea(change)
    // Not another one, opened since.
    const open = asked !== null && openingOf(state) === asked
    if (result.ok) {
      if (open) set({ dialog: null })
      return { saved: true, problem: null }
    }
    if (!open) say(result.message)
    return { saved: false, problem: open ? result.message : null }
  }

  const isActive = (id: string) =>
    state.starting.includes(id) || sessionOf(state.sessions, id)?.status === 'running'

  /** The one `step` places after `at`, going around. From nowhere (-1), it starts at one of the ends. */
  function around<T>(items: T[], at: number, step: 1 | -1): T | undefined {
    const from = at < 0 && step < 0 ? 0 : at
    return items[(from + step + items.length) % items.length]
  }

  /** The panel of a project is open, or its terminals. */
  const withPanel = (projectId: string, open: boolean): Pick<State, 'panels'> => {
    const others = state.panels.filter((id) => id !== projectId)
    return { panels: open ? [...others, projectId] : others }
  }

  const actions = {
    /** Starts the engine again, or retries the first connection. */
    async restart(): Promise<void> {
      if (state.restarting) return
      set({ restarting: true, phase: state.phase === 'failed' ? 'connecting' : state.phase })
      const result = await api.restartDaemon()
      if (result.ok) await ensureLoaded()
      else fail(result.message)
      set({ restarting: false })
    },

    /** Asks first if sessions would end, unless the person has already agreed. */
    async update(endSessions = false): Promise<void> {
      if (state.updating) return
      askedToUpdate = true
      // What is typed from here on is kept for the terminal.
      set({ dialog: null, updating: true, ...requestFocus() })
      const result = await api.updateApp(endSessions)
      askedToUpdate = false
      set({ updating: replacing })
      if (result.ok) return
      if (result.code === SESSIONS_RUNNING) {
        if (state.phase === 'ready' && !state.dialog) set({ dialog: { type: 'update' } })
      } else if (state.phase !== 'ready' || !state.update.available) {
        // Otherwise the notice says it.
        say(result.message)
      }
    },

    async addProject(): Promise<void> {
      const { area } = state.layout
      const added = await ask(area == null ? api.addProject() : api.addProject(area))
      if (!added?.value) return
      const { id } = added.value
      await waitUntil(() => state.phase !== 'ready' || state.projects.some((project) => project.id === id))
      actions.selectProject(id)
      // The button of the empty state is gone, if it was the one clicked.
      actions.focusTerminal()
    },

    /** Asks first if there are ended sessions to lose. With some running, the engine refuses. */
    requestRemoveProject(id: string): void {
      const sessions = state.sessions.filter(({ projectId }) => projectId === id)
      const registered = servicesOf(state.services, id).length > 0
      const lossy = (sessions.length > 0 || registered) && sessions.every(({ status }) => status === 'exited')
      if (lossy) set({ dialog: { type: 'remove-project', id } })
      else void actions.removeProject(id)
    },

    async removeProject(id: string): Promise<void> {
      set({ dialog: null })
      if (await ask(api.removeProject(id))) actions.focusTerminal()
    },

    selectProject(id: string): void {
      if (state.projects.some((project) => project.id === id)) set(inProject(id))
    },

    /** Goes around the projects on the side bar, in its order. */
    cycleProject(step: 1 | -1): void {
      if (state.phase !== 'ready') return
      const projects = shownProjects(state)
      const at = projects.findIndex(({ id }) => id === state.layout.projectId)
      const next = around(projects, at, step)
      if (next) set({ ...inProject(next.id), ...requestFocus() })
    },

    openAreas(): void {
      if (state.phase === 'ready' && knowsAreas(state.projects)) set({ areasRequest: state.areasRequest + 1 })
    },

    /** Shows only one area, or all of them, in the screen that is open. Its last project comes with it. */
    chooseArea(area: string | null): void {
      const { projects, layout, view } = state
      const shown = inArea(projects, area)
      if (state.phase !== 'ready' || !shown[0]) return
      if (area === null || shown.some(({ id }) => id === layout.projectId)) {
        return set({ layout: { ...layout, area }, ...requestFocus() })
      }
      const change = inProject(lastProject(layout, area) ?? shown[0].id)
      set({ ...change, view, layout: { ...change.layout, area }, ...requestFocus() })
    },

    /** To edit an area. With null, to create one, for a project if it comes from it. */
    openArea(area: string | null, projectId: string | null = null): void {
      openings += 1
      const dialog: DialogState = { type: 'area', area, projectId, opening: openings }
      if (state.phase === 'ready' && knowsAreas(state.projects) && targetExists(dialog, state)) set({ dialog })
    },

    /** What is wrong, if it was not saved, for the dialog that is open. */
    async saveArea({ name, previous, projects }: AreaChange): Promise<string | null> {
      if (!knowsAreas(state.projects)) return null
      // Before anything is sent: the engine takes a new area with the name of
      // another as a change of that one, whose projects would be left out.
      const wrong = areaProblem(state.projects, name, previous)
      if (wrong !== null) return wrong
      if (projects.length === 0) return 'Marque pelo menos um projeto.'
      const { dialog } = state
      const fromProject = dialog?.type === 'area' && dialog.projectId !== null
      const area = name.trim()
      const { saved, problem } = await changeArea({ name: area, ...(previous !== undefined && { previous }), projects })
      if (saved && previous === undefined && !fromProject) actions.chooseArea(area)
      else if (saved) actions.focusTerminal()
      return problem
    },

    /** Its projects stay, without an area. The answer is as of `saveArea`. */
    async deleteArea(area: string): Promise<string | null> {
      const { saved, problem } = await changeArea({ name: area, previous: area, projects: [] })
      if (saved) actions.focusTerminal()
      return problem
    },

    /** With null, out of the area it is in. */
    async moveToArea(id: string, area: string | null): Promise<void> {
      const { projects } = state
      const from = projects.find((project) => project.id === id)?.area
      // Not for an engine without areas either.
      if (from === undefined || from === area) return
      // The area whose list changes. The engine takes the project out of the other one.
      const name = area ?? from!
      const members = projects.filter((project) => (project.id === id ? area !== null : project.area === name))
      const change = { name, previous: name, projects: members.map((project) => project.id) }
      if (await ask(api.setArea(change))) actions.focusTerminal()
    },

    openNow(): void {
      if (state.phase !== 'ready') return
      set({ view: 'now' })
      actions.learnPlugins()
    },

    /** Opens Agora, or goes back from it to the project. */
    toggleNow(): void {
      if (state.phase !== 'ready') return
      if (state.view === 'now') set({ view: 'project', ...requestFocus() })
      else actions.openNow()
    },

    openMonitor(): void {
      if (state.phase !== 'ready') return
      set({ view: 'monitor' })
      // Without the plugins there are no limits.
      actions.learnPlugins()
      api.refreshCodexLimits()
    },

    openHistory(): void {
      if (state.phase !== 'ready' || !state.canResume) return
      set({ view: 'history' })
      void ask(api.conversations()).then((read) => set({ conversations: read?.value ?? state.conversations ?? [] }))
    },

    /** In a session of its own, or in the one where it is open. */
    async resumeConversation({ id, projectId, title }: Conversation): Promise<void> {
      const open = sessionWith(state.sessions, id)
      if (open) return actions.showSession(open.id)
      // The second of two quick clicks.
      if (resuming.has(id)) return
      resuming.add(id)
      const name = [...title].slice(0, MAX_TITLE).join('')
      await actions.createSession(projectId, 'claude', { resume: id, title: name }).finally(() => resuming.delete(id))
    },

    /** Opens the Monitor, or goes back from it to the project. */
    toggleMonitor(): void {
      if (state.phase !== 'ready') return
      if (state.view === 'monitor') set({ view: 'project', ...requestFocus() })
      else actions.openMonitor()
    },

    /** In the current project, which shows it again when the person comes back to it. */
    openPanel(): void {
      const { projectId } = state.layout
      if (state.phase !== 'ready' || state.services === null || projectId === null) return
      set({ view: 'project', ...withPanel(projectId, true) })
    },

    openTerminals(): void {
      const { projectId } = state.layout
      if (projectId !== null) set({ view: 'project', ...withPanel(projectId, false), ...requestFocus() })
    },

    /** Not from Agora or the Monitor, where neither is on screen. */
    togglePanel(): void {
      if (state.phase !== 'ready' || state.view !== 'project') return
      if (showsPanel(state)) actions.openTerminals()
      else actions.openPanel()
    },

    /**
     * Of a service or of a container. In the Painel on screen if it is there, as part of an environment, or in that of
     * its project. One out of every project is only in that of one that is in the same environment.
     */
    showLog(id: string): void {
      const isIt = (one: { id: string }) => one.id === id
      const here = inPanel(state)
      const isHere = state.view === 'project' && showsPanel(state) && [...here.services, ...here.containers].some(isIt)
      const known = [...(state.services ?? []), ...state.containers].find(isIt)
      if (!known) return
      const projectId = isHere ? state.layout.projectId : (known.projectId ?? actions.projectBeside(id))
      if (projectId === null) return
      set({
        ...inProject(projectId),
        ...withPanel(projectId, true),
        logs: { ...state.logs, [projectId]: id }
      })
    },

    /** The project in whose Painel a container shows without being in any. The one on screen, if it is one of them. */
    projectBeside(id: string): string | null {
      const beside = (state.environments ?? []).flatMap((environment) => {
        const items = viewsOf(state, environment)
        return items.some(({ container }) => container?.id === id) ? items.flatMap(({ project }) => project ?? []) : []
      })
      const shown = beside.filter((project) => shownProjects(state).includes(project))
      const best = shown.find((project) => project.id === state.layout.projectId) ?? shown[0] ?? beside[0]
      return best?.id ?? null
    },

    /** Why it cannot be saved, for the dialog, which stays open. Then it starts, and is shown. */
    async addService(projectId: string, name: string, command: string, typed?: TypedPlace): Promise<string | null> {
      const wrong = serviceProblem(name, command)
      if (wrong) return wrong.message
      const place = readTyped(typed)
      if ('problem' in place) return place.problem
      const { dialog } = state
      const added = await api.addService({ projectId, name: name.trim(), command: command.trim(), ...place })
      if (!added.ok) {
        if (state.dialog !== dialog) say(added.message)
        return added.message
      }
      const { id } = added.value
      // In the Painel the person goes on there.
      const inPanel = state.view === 'project' && showsPanel(state) && state.layout.projectId === projectId
      if (inPanel) actions.showLog(id)
      set({ ...(state.dialog === dialog && { dialog: null }), creating: state.creating + (inPanel ? 0 : 1) })
      const session = await launch(id, 'startService')
      if (inPanel) return null
      set({ creating: state.creating - 1 })
      if (session !== undefined) actions.showSession(session)
      return null
    },

    openService(id: string): void {
      const dialog: DialogState = { type: 'edit-service', id }
      if (state.phase === 'ready' && targetExists(dialog, state)) set({ dialog })
    },

    /** The answer is as of `addService`. */
    async updateService(id: string, name: string, command: string, typed?: TypedPlace): Promise<string | null> {
      const wrong = serviceProblem(name, command)
      if (wrong) return wrong.message
      const place = readTyped(typed)
      if ('problem' in place) return place.problem
      const { dialog } = state
      const result = await api.updateService({ id, name: name.trim(), command: command.trim(), ...place })
      const open = state.dialog === dialog
      if (!result.ok) {
        if (!open) say(result.message)
        return result.message
      }
      if (open) set({ dialog: null, ...requestFocus() })
      return null
    },

    /**
     * Whether a click on what a service or a container can do is one of its own. The button may
     * do the opposite by the second click of a double one.
     */
    pressService(id: string, clicks: number): boolean {
      const now = performance.now()
      const before = pressed.get(id) ?? -Infinity
      pressed.set(id, now)
      return now - before >= (clicks > 1 ? REPEATED_MS : QUICK_MS)
    },

    async startService(id: string): Promise<void> {
      await launch(id, 'startService')
    },

    async restartService(id: string): Promise<void> {
      await launch(id, 'restartService')
    },

    async stopService(id: string): Promise<void> {
      await ask(api.stopService(id))
    },

    startContainer: (id: string) => act(id, 'start'),
    stopContainer: (id: string) => act(id, 'stop'),
    restartContainer: (id: string) => act(id, 'restart'),

    /** Asks again for the log of the container on screen, after a failure. */
    retryLog: logs.retry,

    /** No terminal could attach to this session of a container, which is gone by then. */
    loseLog: logs.lose,

    /** Asks first if it is running, or about to, or if an environment would be without it. */
    requestRemoveService(id: string): void {
      const service = state.services?.find((service) => service.id === id)
      if (isActive(id) || (service && environmentsWith(state, [service]).length > 0)) set({ dialog: { type: 'remove-service', id } })
      else void actions.removeService(id)
    },

    /** The engine only removes one that ended. */
    async removeService(id: string): Promise<void> {
      set({ dialog: null })
      if (removing.has(id)) return
      removing.add(id)
      try {
        if (isActive(id) && !(await ask(api.stopService(id)))) return
        await waitUntil(() => state.phase !== 'ready' || !isActive(id))
        // With the engine, its session is gone too, and there is a message about it.
        if (state.phase === 'ready' && (await ask(api.removeService(id)))) actions.focusTerminal()
      } finally {
        removing.delete(id)
      }
    },

    /** To edit one, or a new one with null. */
    openEnvironment(id: string | null): void {
      const dialog: DialogState = { type: 'environment', id }
      if (state.phase === 'ready' && !(id !== null && isBusy(state, id)) && targetExists(dialog, state)) set({ dialog })
    },

    /** The answer is as of `addService`. */
    async saveEnvironment(id: string | null, name: string, items: EnvironmentItem[]): Promise<string | null> {
      const wrong = environmentProblem(name, items.length)
      if (wrong !== null) return wrong
      const { dialog } = state
      const result = await api.setEnvironment({ ...(id !== null && { id }), name: name.trim(), items })
      const open = state.dialog === dialog
      if (!result.ok) {
        if (!open) say(result.message)
        return result.message
      }
      if (open) set({ dialog: null, ...requestFocus() })
      return null
    },

    requestRemoveEnvironment(id: string): void {
      const dialog: DialogState = { type: 'remove-environment', id }
      if (state.phase === 'ready' && targetExists(dialog, state)) set({ dialog })
    },

    /** What is in it stays. */
    async removeEnvironment(id: string): Promise<void> {
      set({ dialog: null })
      if (await ask(api.removeEnvironment(id))) actions.focusTerminal()
    },

    /** One without items makes no sense, so the last one takes the environment along. */
    requestRemoveItem(id: string, key: string): void {
      const dialog: DialogState = { type: 'remove-item', id, key }
      if (state.phase !== 'ready' || isBusy(state, id) || !targetExists(dialog, state)) return
      const { items } = state.environments!.find((environment) => environment.id === id)!
      if (items.length === 1) actions.requestRemoveEnvironment(id)
      else set({ dialog })
    },

    /** The others no longer wait for it. */
    async removeItem(id: string, key: string): Promise<void> {
      set({ dialog: null })
      const environment = state.environments?.find((environment) => environment.id === id)
      if (!environment) return
      const left = environment.items.filter((item) => item.key !== key)
      const items = left.map((item) => ({ ...item, needs: item.needs.filter((need) => need !== key) }))
      if (await ask(api.setEnvironment({ id, name: environment.name, items }))) actions.focusTerminal()
    },

    startEnvironment: (id: string) => askEnvironment(id, 'start'),
    stopEnvironment: (id: string) => askEnvironment(id, 'stop'),

    /** In the Painel of a project that is in it, the current one if it is, or in the Monitor if there is none. */
    showEnvironment(id: string): void {
      const environment = state.environments?.find((environment) => environment.id === id)
      if (state.phase !== 'ready' || !environment) return
      const items = viewsOf(state, environment)
      const { projectId } = state.layout
      const isCurrent = projectId !== null && takesPart(items, projectId)
      const shown = shownProjects(state).find((project) => takesPart(items, project.id))
      const project = isCurrent ? projectId : (shown ?? items.find((item) => item.project)?.project)?.id
      if (project === undefined) {
        actions.openMonitor()
        set({ sought: id, layout: { ...state.layout, area: null } })
      } else set({ ...inProject(project), ...withPanel(project, true), sought: id })
    },

    /** The environment that was sought is in front of the person. */
    foundEnvironment(): void {
      if (state.sought !== null) set({ sought: null })
    },

    /** Only because the person asked for it. */
    openRequest(id: string): void {
      const request = state.requests.find((request) => request.id === id)
      if (state.phase === 'ready' && request) set({ dialog: { type: 'request', request, changed: false } })
    },

    /**
     * Answers what the person saw, which is `request`, and nothing newer. The value is why it was not
     * done, for the dialog, which stays open. Once it is allowed, the person goes where it shows.
     */
    async answerRequest(request: ServiceRequest, accept: boolean): Promise<string | null> {
      const { id } = request
      // The dialog already has what is there now.
      if (state.answering !== null || !state.requests.includes(request)) return null
      set({ answering: id })
      const result = await api.answerRequest(id, accept, request.revision)
      // Of another engine.
      if (state.answering !== id) return null
      const open = state.dialog?.type === 'request' && state.dialog.request.id === id
      const waits = state.requests.some((other) => other.id === id)
      set({ answering: null })
      if (!result.ok) {
        if (open && waits && result.code !== 'not_found') return result.message
        if (open) set({ dialog: null })
        say(result.message)
        return null
      }
      if (open) set({ dialog: null, ...requestFocus() })
      const others = state.requests.filter((other) => other.id !== id).length
      if (others > 0) say(others === 1 ? 'Outro pedido espera sua resposta.' : `Outros ${others} pedidos esperam sua resposta.`)
      if (!accept || !open) return null
      const { dialog, view, layout, focusedId } = state
      const place = () => placeOfServices(state, request)
      await waitAtMost(NEWS_MS, () => state.phase !== 'ready' || place() !== null)
      const found = place()
      // The person may have gone elsewhere by then.
      const stayed =
        state.dialog === dialog &&
        state.view === view &&
        state.layout.projectId === layout.projectId &&
        state.focusedId === focusedId
      if (state.phase !== 'ready' || !found || !stayed) return null
      if ('environment' in found) actions.showEnvironment(found.environment)
      else actions.showLog(found.service)
      return null
    },

    async stopDetected(id: string): Promise<void> {
      const server = state.detected.find((server) => server.id === id)
      if (!server || state.ending.includes(id)) return
      const result = await end(id, () => api.stopDetected(id))
      if (!result.ok) say(`${server.name}: ${result.message}`)
    },

    openAdoption(id: string): void {
      const server = state.detected.find((server) => server.id === id)
      if (state.phase !== 'ready' || !server || server.stopping || state.ending.includes(id)) return
      set({ dialog: { type: 'adopt', server } })
    },

    /**
     * Puts a service in the place of what was detected. The problem is for the dialog, which stays open.
     * It is `over` if the program ended all the same, so that there is nothing to try again with.
     */
    async adoptDetected(
      server: Detected,
      { name, command, ...typed }: { name: string; command: string } & TypedPlace
    ): Promise<{ problem: string | null; over: boolean }> {
      const { id } = server
      const wrong = serviceProblem(name, command)
      if (wrong) return { problem: wrong.message, over: false }
      const place = readPlace(typed)
      if ('problem' in place) return { problem: place.problem, over: false }
      if (state.ending.includes(id)) return { problem: null, over: false }
      const { dialog } = state
      const folder = folderOf(state, { ...server, folder: place.folder })
      const params = { id, name: name.trim(), command: command.trim(), folder, port: place.port }
      const before = state.services
      const result = await end(id, () => api.adoptDetected(params))
      const isOpen = () => state.dialog !== null && state.dialog === dialog
      if (!result.ok) {
        // The service is there, and the program is not: nothing is left to do here.
        if (result.code === 'registered_not_started') {
          const added = () => state.services?.find((service) => before?.every((other) => other.id !== service.id))
          await waitAtMost(NEWS_MS, () => added() !== undefined)
          const service = added()
          if (isOpen()) {
            set({ dialog: null })
            if (service) actions.showLog(service.id)
          }
          say(`${server.name}: ${result.message}`)
          return { problem: null, over: false }
        }
        if (!isOpen()) say(`${server.name}: ${result.message}`)
        return { problem: result.message, over: result.code === 'port_in_use' }
      }
      const added = result.value
      if (isOpen()) {
        await waitAtMost(NEWS_MS, () => state.services?.some((service) => service.id === added.id) ?? false)
      }
      if (isOpen()) {
        set({ dialog: null })
        actions.showLog(added.id)
      } else say(`${added.name} agora é um serviço.`)
      return { problem: null, over: false }
    },

    groupNow(nowGroup: State['nowGroup']): void {
      set({ nowGroup })
    },

    dismissAlert(key: number): void {
      set({ alerts: state.alerts.filter((alert) => alert.key !== key) })
    },

    openSettings(): void {
      if (state.phase !== 'ready') return
      set({ dialog: { type: 'settings' }, settingsFailure: null })
      actions.learnPlugins()
    },

    openSearch(): void {
      if (state.phase === 'ready') set({ dialog: { type: 'search' } })
    },

    openShortcuts(): void {
      if (state.phase === 'ready') set({ dialog: { type: 'shortcuts' } })
    },

    /** Goes around the sessions that wait, from the one on screen. */
    showNextWaiting(): void {
      if (state.phase !== 'ready') return
      const next = nextWaiting(state.sessions, showsPanes(state) ? focusedPane(state) : null, state.requests)
      if (next) actions.showSession(next.id)
      else say('Nenhuma sessão precisa de você.')
    },

    /** Only the first time: each question starts a login shell for each agent. */
    learnPlugins(): void {
      if (!state.plugins.states && !state.plugins.checking) void checkPlugins()
    },

    checkPlugins(): void {
      if (!state.plugins.checking) void checkPlugins()
    },

    installPlugin: (name: PluginName) => changePlugin('install', name),
    removePlugin: (name: PluginName) => changePlugin('remove', name),

    setCodexOwnProcess: (on: boolean) => saveSetting('codexOwnProcess', on),

    /** Only for an engine that sends it. */
    async setAutoServices(on: boolean): Promise<void> {
      if (state.settings.autoServices !== undefined) await saveSetting('autoServices', on)
    },

    toggleProject(id: string): void {
      const { layout } = state
      const open = layout.open.includes(id) ? layout.open.filter((other) => other !== id) : [...layout.open, id]
      set({ layout: { ...layout, open } })
    },

    /** Opens the dialog for the current project. */
    openNewSession(): void {
      if (state.phase !== 'ready') return
      const project = currentProject(state)
      if (project) set({ dialog: { type: 'new-session', projectId: project.id, service: false } })
      else say(NO_PROJECT)
    },

    /** The same dialog, for a service. */
    openNewService(projectId: string): void {
      const dialog: DialogState = { type: 'new-session', projectId, service: true }
      if (state.phase === 'ready' && state.services !== null && targetExists(dialog, state)) set({ dialog })
    },

    /** Without the dialog. */
    async createInCurrentProject(kind: OpenKind): Promise<void> {
      if (state.phase !== 'ready') return
      const project = currentProject(state)
      if (project) await actions.createSession(project.id, kind)
      else say(NO_PROJECT)
    },

    dismissDialog(): void {
      set({ dialog: null })
    },

    async createSession(
      projectId: string,
      kind: OpenKind,
      more: Pick<NewSession, 'resume' | 'title'> = {}
    ): Promise<void> {
      set({ dialog: null, creating: state.creating + 1 })
      const created = await ask(api.createSession({ projectId, kind, ...INITIAL_SIZE, ...more }))
        .then(async (created) => {
          if (created) await untilTold(created.value.id)
          return created
        })
        .finally(() => {
          set({ creating: state.creating - 1 })
          if (!isStarting()) told.clear()
        })
      if (!created) return
      unseen.add(created.value.id)
      actions.showSession(created.value.id)
    },

    async renameSession(id: number, title: string): Promise<void> {
      await ask(api.renameSession(id, title))
    },

    async colorSession(id: number, color: Color | null): Promise<void> {
      await ask(api.colorSession(id, color))
    },

    /** Its pane has the field for the name. */
    renameFocusedSession(): void {
      const id = focusedPane(state)
      const serviceId = state.sessions.find((session) => session.id === id)?.serviceId
      // Its name is that of the service.
      if (serviceId != null) actions.openService(serviceId)
      else if (id !== null) set({ renameRequest: state.renameRequest + 1 })
    },

    /** Asks first if the session is running. */
    requestCloseSession(id: number): void {
      const session = state.sessions.find((session) => session.id === id)
      // One that is stopping only has to leave the list too.
      if (session?.status === 'running' && !session.stopping) set({ dialog: { type: 'close-session', id } })
      else if (session) void actions.closeSession(id)
    },

    closeFocusedSession(): void {
      const id = focusedPane(state)
      if (id !== null) actions.requestCloseSession(id)
    },

    async closeSession(id: number): Promise<void> {
      set({ dialog: null })
      if (await ask(api.closeSession(id))) actions.focusTerminal()
    },

    /** Puts a session in the grid of its project, if it is not there, and focuses it. */
    showSession(id: number): void {
      const session = state.sessions.find((session) => session.id === id)
      if (!session) return
      const { projectId } = session
      const change = inProject(projectId)
      const panes = panesOf(change.layout)
      const focused = projectId === state.layout.projectId ? focusedPane(state) : (panes[0] ?? null)
      const layout = { ...change.layout, panes: { ...change.layout.panes, [projectId]: showSession(panes, id, focused) } }
      // All at once: no other session of the project has the focus on the way.
      set({ ...change, ...withPanel(projectId, false), layout, focusedId: id, ...requestFocus() })
    },

    /** Goes around the sessions of the project, in the order of the side bar. */
    cycleSession(step: 1 | -1): void {
      const sessions = sessionsOf(state, state.layout.projectId)
      const focused = focusedPane(state)
      const at = sessions.findIndex(({ id }) => id === focused)
      const next = around(sessions, at, step)
      if (next) actions.showSession(next.id)
    },

    /** To the place, from 0, that another of its project has in the side bar. */
    moveSession(id: number, to: number): void {
      const moved = state.sessions.find((session) => session.id === id)
      if (!moved) return
      const keys = sessionsOf(state, moved.projectId).map(orderKey)
      const from = keys.indexOf(orderKey(moved))
      if (to === from || to < 0 || to >= keys.length) return
      keys.splice(to, 0, ...keys.splice(from, 1))
      set({ layout: { ...state.layout, order: { ...state.layout.order, [moved.projectId]: keys } } })
    },

    /** The one used before the one on screen, in any project. From Agora, the one that was on screen. */
    showLastSession(): void {
      const current = showsPanes(state) ? focusedPane(state) : null
      const last = used.find((id) => id !== current && state.sessions.some((session) => session.id === id))
      if (last !== undefined) actions.showSession(last)
    },

    focusPane(id: number): void {
      if (state.focusedId !== id && currentPanes(state).includes(id)) set({ focusedId: id })
    },

    /** By position in the grid, from 1 to 4. */
    focusPaneAt(position: number): void {
      const id = currentPanes(state)[position - 1]
      if (id !== undefined) set({ focusedId: id, ...requestFocus() })
    },

    focusToward(direction: Direction): void {
      const from = focusedPane(state)
      const id = from === null ? null : paneToward(currentPanes(state), from, direction)
      if (id !== null) set({ focusedId: id, ...requestFocus() })
    },

    /** Gives the focus back to the terminal, after what was done around it. */
    focusTerminal(): void {
      set(requestFocus())
    },

    notify: say,

    /** Takes a pane out of the grid; the session goes on. */
    hidePane(id: number): void {
      const panes = currentPanes(state)
      const change = id === focusedPane(state) ? { focusedId: neighbour(panes, id), maximized: false } : {}
      setPanes(hideSession(panes, id), { ...change, ...requestFocus() })
    },

    hideFocusedPane(): void {
      const id = focusedPane(state)
      if (id !== null) actions.hidePane(id)
    },

    swapPanes(a: number, b: number): void {
      setPanes(swapPanes(currentPanes(state), a, b), { focusedId: a })
    },

    /** Shows only one pane, the focused one if none is given, or all again. */
    toggleMaximized(id: number | null = focusedPane(state)): void {
      set({ focusedId: id, maximized: !state.maximized })
    },

    setSplit(split: number): void {
      set({ layout: { ...state.layout, split: clampSplit(split) } })
    }
  }

  return {
    api,
    monitor,
    getState: () => state,
    /** True only once, and only for a session that this window created. */
    claimUnseen: (id: number): boolean => unseen.delete(id),
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    actions,

    start(): void {
      const saveIfHidden = () => {
        if (document.visibilityState === 'hidden') saveNow()
      }
      const followWindow = () => {
        const windowActive = document.hasFocus() && document.visibilityState === 'visible'
        if (windowActive !== state.windowActive) set({ windowActive })
      }
      followWindow()
      window.addEventListener('focus', followWindow)
      window.addEventListener('blur', followWindow)
      document.addEventListener('visibilitychange', followWindow)
      window.addEventListener('pagehide', saveNow)
      document.addEventListener('visibilitychange', saveIfHidden)
      stops = [
        () => window.removeEventListener('focus', followWindow),
        () => window.removeEventListener('blur', followWindow),
        () => document.removeEventListener('visibilitychange', followWindow),
        () => window.removeEventListener('pagehide', saveNow),
        () => document.removeEventListener('visibilitychange', saveIfHidden),
        // Before asking for the state, so that nothing is missed in between.
        api.onEvent(receive),
        api.onOpenSession(openRequested),
        api.onPluginActive(markActive),
        api.onUpdateState((update) => set({ update })),
        api.onConnection(follow),
        api.onCodexLimits((codexLimits) => set({ codexLimits }))
      ]
      const { codexLimits } = state
      void api.codexLimits().then((result) => {
        // Unless there is something newer.
        if (result.ok && state.codexLimits === codexLimits) set({ codexLimits: result.value })
      })
      void ensureLoaded()
    },

    stop(): void {
      saveNow()
      clearTimeout(toastTimer)
      logs.forget()
      for (const stop of stops) stop()
      stops = []
    }
  }
}

export const StoreContext = createContext<Store | null>(null)

export function useStoreContext(): Store {
  const store = useContext(StoreContext)
  if (!store) throw new Error('There is no StoreContext')
  return store
}

/** Follows one value of the state, for what should not render at every change. */
export function useSelector<T>(select: (state: State) => T): T {
  const { subscribe, getState } = useStoreContext()
  return useSyncExternalStore(subscribe, () => select(getState()))
}

export function useStore(): { state: State; actions: Store['actions'] } {
  return { state: useSelector((state) => state), actions: useStoreContext().actions }
}
