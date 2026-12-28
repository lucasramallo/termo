// What the window shows. The engine owns projects and sessions: they only
// change here through its events. The rest is the layout and passing UI state.

import { createContext, useContext, useSyncExternalStore } from 'react'
import type {
  AgentName,
  AgentStatus,
  AreaChange,
  ConnectionStatus,
  DaemonEvent,
  EngineSnapshot,
  Layout,
  PluginStates,
  Project,
  Result,
  Session,
  SessionKind,
  Settings,
  TermoApi,
  UpdateState
} from '../../../shared/api'
import { SESSIONS_RUNNING } from '../../../shared/api'
import { areaExists, areaProblem, followRename, inArea, knowsAreas, lastProject, newNameOf } from './areas'
import { nextWaiting } from './attention'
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

const SAVE_DELAY_MS = 300
const TOAST_MS = 6000
/** Until a terminal is attached and tells its own. */
const INITIAL_SIZE = { cols: 80, rows: 24 }
const NO_PROJECT = 'Adicione um projeto antes de abrir uma sessão.'

export type DialogState =
  | { type: 'new-session'; projectId: string }
  | { type: 'close-session'; id: number }
  | { type: 'remove-project'; id: string }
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

/** The plugins that make the agents tell their status. */
export interface Plugins {
  /** Null until asked for. */
  states: PluginStates | null
  checking: boolean
  /** Why the states are not known. */
  failure: string | null
  /** What is being done with each agent, until its new state is known. */
  running: Partial<Record<AgentName, 'install' | 'remove'>>
  /** What went wrong the last time, for each agent. */
  errors: Partial<Record<AgentName, { action: 'install' | 'remove'; message: string }>>
}

interface EngineState {
  projects: Project[]
  sessions: Session[]
  settings: Settings
}

export interface State extends EngineState {
  /** `failed` is a first connection that did not work; `lost`, an engine that is gone. */
  phase: 'connecting' | 'failed' | 'ready' | 'lost'
  /** Why, in `failed`. */
  failure: string
  restarting: boolean
  update: UpdateState
  /** Since the click until there is an answer, or while another engine takes the place of this one. */
  updating: boolean
  /** `now` is the screen with the agents of every project. */
  view: 'project' | 'now'
  nowGroup: 'status' | 'project'
  /** False for an engine from before the settings, which knows no status either. */
  canSaveSettings: boolean
  /** Why the last change was not saved. */
  settingsFailure: string | null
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
  update: { available: false, failure: null },
  updating: false,
  view: 'project',
  nowGroup: 'status',
  canSaveSettings: false,
  settingsFailure: null,
  plugins: { states: null, checking: false, failure: null, running: {}, errors: {} },
  projects: [],
  sessions: [],
  settings: defaultSettings,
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

/** Sessions in the grid of the current project, in order. */
export const currentPanes = (state: State): number[] => panesOf(state.layout)

export function focusedPane(state: State): number | null {
  const panes = currentPanes(state)
  return panes.find((id) => id === state.focusedId) ?? panes[0] ?? null
}

/** The session in front of the person, whose news they see as they happen. */
export function viewedSession(state: State): number | null {
  return state.windowActive && state.phase === 'ready' && state.view === 'project' ? focusedPane(state) : null
}

/** Taking the same event twice changes nothing. */
function applyEvent(engine: EngineState, { event, data }: DaemonEvent): EngineState {
  const { projects, sessions, settings } = engine
  const upsert = <T extends { id: unknown }>(list: T[], item: T) =>
    list.some(({ id }) => id === item.id) ? list.map((old) => (old.id === item.id ? item : old)) : [...list, item]
  switch (event) {
    case 'project.added':
      return { projects: upsert(projects, data), sessions, settings }
    case 'projects.updated':
      return { projects: data.projects, sessions, settings }
    case 'project.removed':
      return {
        projects: projects.filter(({ id }) => id !== data.id),
        sessions: sessions.filter(({ projectId }) => projectId !== data.id),
        settings
      }
    case 'session.created':
    case 'session.updated':
      return { projects, sessions: upsert(sessions, data), settings }
    case 'session.closed':
      return { projects, sessions: sessions.filter(({ id }) => id !== data.id), settings }
    case 'settings.updated':
      return { projects, sessions, settings: data }
    default:
      // For the terminals, for the notifications, or from a newer engine.
      return engine
  }
}

function targetExists(dialog: DialogState, { projects, sessions }: EngineSnapshot): boolean {
  if (dialog.type === 'settings' || dialog.type === 'search' || dialog.type === 'shortcuts') return true
  if (dialog.type === 'update') return true
  if (dialog.type === 'area') return dialog.area === null ? knowsAreas(projects) : areaExists(projects, dialog.area)
  if (dialog.type === 'close-session') return sessions.some(({ id }) => id === dialog.id)
  const projectId = dialog.type === 'new-session' ? dialog.projectId : dialog.id
  return projects.some(({ id }) => id === projectId)
}

export type Store = ReturnType<typeof createStore>

export function createStore(api: TermoApi) {
  let state = initial
  const listeners = new Set<() => void>()
  let stops: (() => void)[] = []

  /** The load under way, and the events that arrived during it. */
  let loading: Promise<void> | undefined
  let early: DaemonEvent[] = []

  /** Sessions created here that no terminal attached to yet. */
  const unseen = new Set<number>()

  /** Sessions that had the focus, from the last one. */
  let used: number[] = []

  /** Those told to the engine as seen that are still unread here. */
  const reported = new Set<number>()
  /** The click on the update has no answer yet. */
  let askedToUpdate = false
  /** Another engine is taking the place of this one. */
  let replacing = false
  /** To be opened once there is a state. */
  let requested: number | undefined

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
  }

  function rememberUsed(): void {
    const id = state.phase === 'ready' && state.view === 'project' ? focusedPane(state) : null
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
    let engine: EngineState = { settings: defaultSettings, ...result.value }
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
    used = []
    requested = undefined
    set({
      phase,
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
    if (status === 'lost') lose()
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
  }

  function receive(event: DaemonEvent): void {
    if (loading) {
      early.push(event)
      return
    }
    // Without a load under way the state is still to be asked for.
    if (state.phase !== 'ready') return
    if (event.event === 'session.attention') {
      const { id, status } = event.data
      if (id === viewedSession(state) || !state.sessions.some((other) => other.id === id && other.unread)) return
      alertKeys += 1
      return set({ alerts: [...state.alerts.filter((alert) => alert.id !== id), { key: alertKeys, id, status }] })
    }
    const engine = applyEvent(state, event)
    if (engine === state) return
    if (event.event === 'session.updated' || event.event === 'settings.updated') return set(engine)

    const { projects, view, dialog } = state
    const followed = followRename(state.layout, projects, engine.projects)
    // In Agora no project is on screen: the area stays, if it still exists, and not the project that left it.
    const { area: shown } = followed
    const stays = view === 'now' && shown != null && areaExists(engine.projects, shown)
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

  async function changePlugin(action: 'install' | 'remove', agent: AgentName): Promise<void> {
    if (state.plugins.running[agent]) return
    const { [agent]: _, ...others } = state.plugins.errors
    setPlugins({ running: { ...state.plugins.running, [agent]: action }, errors: others })
    const result = await (action === 'install' ? api.installPlugin(agent) : api.removePlugin(agent))
    await checkPlugins()
    const { states, errors } = state.plugins
    const { [agent]: __, ...running } = state.plugins.running
    // It may have worked in the end, after the time was over for example.
    const now = states?.[agent] ?? 'available'
    const worked = action === 'install' && ['installed', 'needs-approval', 'active'].includes(now)
    if (result.ok || worked) setPlugins({ running })
    else setPlugins({ running, errors: { ...errors, [agent]: { action, message: result.message } } })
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

  /** The one `step` places after `at`, going around. From nowhere (-1), it starts at one of the ends. */
  function around<T>(items: T[], at: number, step: 1 | -1): T | undefined {
    const from = at < 0 && step < 0 ? 0 : at
    return items[(from + step + items.length) % items.length]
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
      actions.selectProject(added.value.id)
      // The button of the empty state is gone, if it was the one clicked.
      actions.focusTerminal()
    },

    /** Asks first if there are ended sessions to lose. With some running, the engine refuses. */
    requestRemoveProject(id: string): void {
      const sessions = state.sessions.filter(({ projectId }) => projectId === id)
      const lossy = sessions.length > 0 && sessions.every(({ status }) => status === 'exited')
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
      const next = nextWaiting(state.sessions, state.view === 'project' ? focusedPane(state) : null)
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

    installPlugin: (agent: AgentName) => changePlugin('install', agent),
    removePlugin: (agent: AgentName) => changePlugin('remove', agent),

    /** Shown at once, and undone if the engine does not save it. */
    async setCodexOwnProcess(codexOwnProcess: boolean): Promise<void> {
      if (!state.canSaveSettings || savingSettings) return
      savingSettings = true
      const before = state.settings
      const settings: Settings = { ...before, codexOwnProcess }
      set({ settings, settingsFailure: null })
      const result = await api.setSettings(settings)
      savingSettings = false
      if (result.ok) return
      // Unless there is something newer.
      set({ settingsFailure: result.message, ...(state.settings === settings && { settings: before }) })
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
      if (project) set({ dialog: { type: 'new-session', projectId: project.id } })
      else say(NO_PROJECT)
    },

    /** Without the dialog. */
    async createInCurrentProject(kind: SessionKind): Promise<void> {
      if (state.phase !== 'ready') return
      const project = currentProject(state)
      if (project) await actions.createSession(project.id, kind)
      else say(NO_PROJECT)
    },

    dismissDialog(): void {
      set({ dialog: null })
    },

    async createSession(projectId: string, kind: SessionKind): Promise<void> {
      set({ dialog: null, creating: state.creating + 1 })
      const created = await ask(api.createSession({ projectId, kind, ...INITIAL_SIZE })).finally(() =>
        set({ creating: state.creating - 1 })
      )
      if (!created) return
      unseen.add(created.value.id)
      actions.showSession(created.value.id)
    },

    async renameSession(id: number, title: string): Promise<void> {
      await ask(api.renameSession(id, title))
    },

    /** Its pane has the field for the name. */
    renameFocusedSession(): void {
      if (focusedPane(state) !== null) set({ renameRequest: state.renameRequest + 1 })
    },

    /** Asks first if the session is running. */
    requestCloseSession(id: number): void {
      const session = state.sessions.find((session) => session.id === id)
      if (session?.status === 'running') set({ dialog: { type: 'close-session', id } })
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
      set({ ...change, layout, focusedId: id, ...requestFocus() })
    },

    /** Goes around the sessions of the project, in the order of the side bar. */
    cycleSession(step: 1 | -1): void {
      const sessions = state.sessions.filter(({ projectId }) => projectId === state.layout.projectId)
      const focused = focusedPane(state)
      const at = sessions.findIndex(({ id }) => id === focused)
      const next = around(sessions, at, step)
      if (next) actions.showSession(next.id)
    },

    /** The one used before the one on screen, in any project. From Agora, the one that was on screen. */
    showLastSession(): void {
      const current = state.view === 'project' ? focusedPane(state) : null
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
        api.onConnection(follow)
      ]
      void ensureLoaded()
    },

    stop(): void {
      saveNow()
      clearTimeout(toastTimer)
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
