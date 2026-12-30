// What the search finds: sessions, projects and actions, the best results first.

import type { Project, Service, Session } from '../../../shared/api'
import { environmentLabel, exitLabel, folderHint, kindNames, kinds, serviceStatusNames, sessionNotes, shownKind, statusNames } from '../labels'
import { agentSessions } from './attention'
import { type EnvironmentState, environmentState, type EnvironmentView, viewsOf } from './environments'
import { sessionOf } from './services'
import type { ShortcutId } from './shortcuts'
import { showsPanel, type State, type Store } from './store'

export interface SearchItem {
  /** The same while what it opens exists. */
  key: string
  name: string
  /** What tells it from others with the same name. */
  note: string
  /** What it finds beyond its name, as it is compared. */
  more: string
  session?: Session
  /** With its session, if it has one. */
  service?: Service
  environment?: EnvironmentState
  project?: Project
  /** That does the same. */
  shortcut?: ShortcutId
  run: (actions: Store['actions']) => void
}

/** Without case or accents. */
export const plain = (text: string) => text.normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase()

/** All there is to find, in the order it has without a text. */
export function searchItems(state: State): SearchItem[] {
  const { projects, sessions, layout, view, services = null } = state
  const named = (project: Project) => {
    const hint = folderHint(project, projects)
    return hint === undefined ? project.name : `${project.name} (${hint})`
  }
  const current = projects.find(({ id }) => id === layout.projectId)

  const ofSession = (session: Session): SearchItem => {
    const { id, title, agent, status } = session
    const kind = kindNames[shownKind(session)]
    const project = projects.find((project) => project.id === session.projectId)
    const about = [
      title.toLowerCase() === kind.toLowerCase() ? '' : kind,
      status === 'exited' ? exitLabel(session) : '',
      project ? named(project) : ''
    ].filter(Boolean)
    return {
      key: `session-${id}`,
      name: title,
      note: about.join(' · '),
      more: plain([...about, agent ? statusNames[agent.status] : ''].join(' ')),
      session,
      run: (actions) => actions.showSession(id)
    }
  }

  /** One that never started has no terminal to show, but its place in the Painel. */
  const ofService = (service: Service): SearchItem => {
    const session = sessionOf(sessions, service.id)
    const project = projects.find(({ id }) => id === service.projectId)
    const notes = session ? sessionNotes(session) : [serviceStatusNames.stopped]
    const about = [kindNames.service, ...notes, project ? named(project) : ''].filter(Boolean)
    return {
      key: `service-${service.id}`,
      name: service.name,
      note: about.join(' · '),
      more: plain([...about, service.command].join(' ')),
      session,
      service,
      run: (actions) => {
        if (session) return actions.showSession(session.id)
        actions.showLog(service.id)
        actions.focusTerminal()
      }
    }
  }

  /** Each one, and what can be done to all of it now. */
  const ofEnvironment = (view: EnvironmentView): SearchItem[] => {
    const { id, name } = view.environment
    const environment = environmentState(view)
    const note = `Ambiente · ${environmentLabel(environment)}`
    // What is in it finds it too.
    const more = plain([note, ...view.items.map((item) => item.name)].join(' '))
    const doing = (verb: 'Iniciar' | 'Parar', run: SearchItem['run']): SearchItem => ({
      key: `${verb === 'Iniciar' ? 'start' : 'stop'}-environment-${id}`,
      name: `${verb} ${name}`,
      note: 'Ação · Ambiente',
      more: plain('Ação Ambiente tudo'),
      run
    })
    const busy = state.asked[id] !== undefined
    return [
      { key: `environment-${id}`, name, note, more, environment, run: (actions) => actions.showEnvironment(id) },
      ...(environment.canStart && !busy ? [doing('Iniciar', (actions) => void actions.startEnvironment(id))] : []),
      ...(environment.canStop && !busy ? [doing('Parar', (actions) => void actions.stopEnvironment(id))] : [])
    ]
  }

  const ofProject = (project: Project): SearchItem => {
    const note = ['Projeto', folderHint(project, projects)].filter(Boolean).join(' · ')
    return {
      key: `project-${project.id}`,
      name: project.name,
      note,
      more: plain(note),
      project,
      run: (actions) => {
        actions.selectProject(project.id)
        actions.focusTerminal()
      }
    }
  }

  const action = (
    key: string,
    name: string,
    run: SearchItem['run'],
    { note = 'Ação', shortcut }: Partial<Pick<SearchItem, 'note' | 'shortcut'>> = {}
  ): SearchItem => ({
    key: `action-${key}`,
    name,
    note,
    more: plain(note),
    shortcut,
    run
  })

  // By urgency, which starts with the ones that wait.
  const agents = agentSessions(sessions)
  const others = sessions.filter((session) => !agents.includes(session) && session.kind !== 'service')
  return [
    ...[...agents, ...others].map(ofSession),
    ...(services ?? []).map(ofService),
    ...(state.environments ?? []).flatMap((environment) =>
      ofEnvironment({
        environment,
        items: viewsOf(state, environment),
        progress: state.environmentProgress.find(({ id }) => id === environment.id)
      })
    ),
    ...state.requests.flatMap(({ id, sessionId }) => {
      const session = sessions.find((session) => session.id === sessionId)
      return session ? [action(`request-${id}`, `Ver pedido de ${session.title}`, (actions) => actions.openRequest(id))] : []
    }),
    ...projects.map(ofProject),
    ...(view === 'now' ? [] : [action('now', 'Abrir Agora', (actions) => actions.openNow(), { shortcut: 'toggle-now' })]),
    ...(view === 'monitor'
      ? []
      : [action('monitor', 'Abrir Monitor', (actions) => actions.openMonitor(), { shortcut: 'toggle-monitor' })]),
    ...(state.canResume && view !== 'history'
      ? [action('history', 'Abrir Histórico', (actions) => actions.openHistory())]
      : []),
    ...(current
      ? kinds.map((kind) =>
          action(
            kind,
            `Nova sessão: ${kindNames[kind]}`,
            (actions) => void actions.createSession(current.id, kind),
            { note: `Ação · ${named(current)}`, shortcut: `new-${kind}` }
          )
        )
      : []),
    ...(current && services
      ? [
          action('new-service', 'Nova sessão: Serviço', (actions) => actions.openNewService(current.id), {
            note: `Ação · ${named(current)}`
          }),
          view === 'project' && showsPanel(state)
            ? action('terminals', 'Abrir Terminais', (actions) => actions.openTerminals(), { shortcut: 'toggle-panel' })
            : action('panel', 'Abrir Painel', (actions) => actions.openPanel(), {
                ...(view === 'project' && { shortcut: 'toggle-panel' })
              })
        ]
      : []),
    ...(state.environments ? [action('new-environment', 'Novo ambiente', (actions) => actions.openEnvironment(null))] : []),
    action('add-project', 'Adicionar projeto', (actions) => void actions.addProject()),
    action('shortcuts', 'Atalhos do teclado', (actions) => actions.openShortcuts(), { shortcut: 'shortcuts' })
  ]
}

/** Lower is better: at the start, at the start of a word, or anywhere else. */
function placeOf(word: string, text: string): number | undefined {
  let at = text.indexOf(word)
  if (at <= 0) return at === 0 ? 0 : undefined
  for (; at > 0; at = text.indexOf(word, at + 1)) {
    if (!/[\p{L}\p{N}]/u.test(text[at - 1]!)) return 1
  }
  return 2
}

/** The items with all the words of `query`. In the name they count for more than beside it. */
export function find(items: SearchItem[], query: string): SearchItem[] {
  const words = plain(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return items
  const found: { item: SearchItem; rank: number }[] = []
  for (const item of items) {
    const name = plain(item.name)
    const places = words.map((word) => {
      const beside = placeOf(word, item.more)
      // There, which one comes first means nothing.
      return placeOf(word, name) ?? (beside === undefined ? undefined : Math.max(1, beside) + 2)
    })
    if (places.includes(undefined)) continue
    const whole = name === words.join(' ')
    found.push({ item, rank: whole ? -1 : places.reduce<number>((sum, place) => sum + place!, 0) })
  }
  return found.sort((a, b) => a.rank - b.rank).map(({ item }) => item)
}
