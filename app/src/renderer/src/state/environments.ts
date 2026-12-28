// The environments: what each one has, how it goes, and where it shows. What an
// item does is told by the engine, whoever started it.

import type { Container, Environment, EnvironmentItem, EnvironmentProgress, ItemProgress, ItemTarget, Project, Service } from '../../../shared/api'
import { type ContainerStatus, isActive as isContainerActive } from './containers'
import { type ServiceStatus, sessionOf } from './services'
import { shownProjects, type State } from './store'

export type ItemStatus = ServiceStatus | ContainerStatus | 'waiting' | 'blocked'

/** An item with what is known of what it is about. */
export interface ItemView {
  /** The id of the one that it is in. */
  environment: string
  key: string
  name: string
  target: ItemTarget
  /** The names of those that it depends on. */
  needs: string[]
  /** Undefined if its folder is out of every project. */
  project: Project | undefined
  service?: Service
  /** Undefined also for one that does not exist yet, or that Docker did not tell of. */
  container?: Container
  /** Undefined until it is told. */
  progress: ItemProgress | undefined
  /** It runs, ready or not. */
  active: boolean
}

type Known = Pick<State, 'projects' | 'services' | 'containers' | 'sessions' | 'starting' | 'environments' | 'environmentProgress'>

/** What Compose reads by itself. */
const DEFAULT_FILE = /^(docker-)?compose(\.override)?\.ya?ml$/

const clean = (path: string) => path.replace(/(?<=.)\/+$/, '')

/** Without looking at the disk, which only the engine can. */
function absolute(folder: string, file: string): string {
  const parts: string[] = []
  for (const part of (file.startsWith('/') ? file : `${folder}/${file}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

type Origin = Pick<Container, 'folder' | 'files' | 'service'>

/** The same service of the same files of Compose, which either may leave out. */
export function sameContainer(a: Origin, b: Origin): boolean {
  const folder = clean(a.folder)
  if (a.service !== b.service || clean(b.folder) !== folder) return false
  const [own, other] = [a.files, b.files].map((files) => files.map((file) => absolute(folder, file)))
  if (own!.length > 0 && other!.length > 0) return own!.join('\n') === other!.join('\n')
  return [...own!, ...other!].every(
    (file) => file.startsWith(`${folder}/`) && DEFAULT_FILE.test(file.slice(folder.length + 1))
  )
}

/** The container of an item, as the engine finds it: one that runs comes first. */
export function containerOf(target: ItemTarget, containers: Container[]): Container | undefined {
  if (target.type !== 'container') return undefined
  const ours = containers.filter((container) => sameContainer(target, container))
  return ours.find(isContainerActive) ?? ours[0]
}

/** The closest project that has this folder. */
function projectOf(folder: string, projects: Project[]): Project | undefined {
  const having = projects.filter(({ path }) => `${clean(folder)}/`.startsWith(`${clean(path)}/`))
  return having.sort((a, b) => b.path.length - a.path.length)[0]
}

export const progressOf = ({ environmentProgress }: Pick<State, 'environmentProgress'>, id: string) =>
  environmentProgress.find((progress) => progress.id === id)

/** Its items, in their order. */
export function viewsOf(state: Known, environment: Environment): ItemView[] {
  const { projects, services, containers, sessions, starting } = state
  const progress = progressOf(state, environment.id)
  const serviceOf = (item: EnvironmentItem) =>
    item.type === 'service' ? services?.find(({ id }) => id === item.serviceId) : undefined
  const nameOf = (item: EnvironmentItem) => (item.type === 'container' ? item.service : (serviceOf(item)?.name ?? item.key))
  const names = new Map(environment.items.map((item) => [item.key, nameOf(item)]))
  return environment.items.map((item): ItemView => {
    const service = serviceOf(item)
    const own = progress?.items.find(({ key }) => key === item.key)
    // An engine from before it told which one it is leaves it to be found.
    const container =
      own?.container === undefined ? containerOf(item, containers) : containers.find(({ id }) => id === own.container)
    const projectId = service?.projectId ?? container?.projectId
    return {
      environment: environment.id,
      key: item.key,
      name: names.get(item.key)!,
      target: item,
      needs: item.needs.map((need) => names.get(need) ?? need),
      project:
        projectId != null || item.type === 'service' || container
          ? projects.find(({ id }) => id === projectId)
          : projectOf(item.folder, projects),
      service,
      container,
      progress: own,
      active: service
        ? starting.includes(service.id) || sessionOf(sessions, service.id)?.status === 'running'
        : container !== undefined && isContainerActive(container)
    }
  })
}

export const takesPart = (views: ItemView[], projectId: string): boolean =>
  views.some(({ project }) => project?.id === projectId)

export interface EnvironmentView {
  environment: Environment
  items: ItemView[]
  progress: EnvironmentProgress | undefined
}

const viewOf = (state: Known, environment: Environment): EnvironmentView => ({
  environment,
  items: viewsOf(state, environment),
  progress: progressOf(state, environment.id)
})

/** Those that a project is in, with all that they have. */
export function environmentsOf(state: Known, projectId: string | null): EnvironmentView[] {
  if (projectId === null || !state.environments) return []
  return state.environments.map((each) => viewOf(state, each)).filter(({ items }) => takesPart(items, projectId))
}

/** Those of the area on screen: with a project of it, even if others are not. */
export function shownEnvironments(state: State): EnvironmentView[] {
  const all = (state.environments ?? []).map((each) => viewOf(state, each))
  if (state.layout.area == null) return all
  const projects = shownProjects(state)
  return all.filter(({ items }) => projects.some(({ id }) => takesPart(items, id)))
}

/** The names of those that have one of these services, which leave them once they are deleted. */
export function environmentsWith({ environments }: Pick<State, 'environments'>, services: Service[]): string[] {
  const has = (item: EnvironmentItem) => item.type === 'service' && services.some(({ id }) => id === item.serviceId)
  return (environments ?? []).filter(({ items }) => items.some(has)).map(({ name }) => name)
}

/** Ids of what shows in these. Of a service and of a container they are never the same. */
export const idsIn = (views: EnvironmentView[]): Set<string> =>
  new Set(views.flatMap(({ items }) => items.map(({ service, container }) => service?.id ?? container?.id ?? '')))

/**
 * How an item shows. What only its own state tells comes first: that it is about
 * to end, for example. `own` is undefined for a container that does not exist.
 */
export function itemStatus({ progress }: ItemView, own: ServiceStatus | ContainerStatus | undefined): ItemStatus {
  if (own === 'stopping' || own === 'restarting' || own === 'paused' || own === 'unhealthy') return own
  if (!progress) return own ?? 'stopped'
  return progress.state === 'ready' ? 'running' : progress.state
}

/** It had only to end, and did. */
const hasFinished = ({ progress }: ItemView) => progress?.state === 'stopped' && progress.code === 'finished'

export interface EnvironmentState {
  status: 'running' | 'starting' | 'stopping' | 'stopped' | 'failed'
  ready: number
  /** Those that had only to end, and did. */
  finished: number
  total: number
  failed: ItemView[]
  blocked: ItemView[]
  /** Something in it runs. */
  active: boolean
  canStart: boolean
  canStop: boolean
  busy: boolean
}

export function environmentState({ items, progress }: EnvironmentView): EnvironmentState {
  const phase = progress?.phase ?? 'idle'
  const being = (state: ItemProgress['state']) => items.filter((item) => item.progress?.state === state)
  const [failed, blocked, ready] = [being('failed'), being('blocked'), being('ready').length]
  const active = items.some((item) => item.active)
  const total = items.length
  const finished = items.filter(hasFinished).length
  const ended = failed.length + blocked.length > 0 ? 'failed' : active ? 'running' : 'stopped'
  return {
    status: phase === 'idle' ? ended : phase,
    ready,
    finished,
    total,
    failed,
    blocked,
    active,
    canStart: phase === 'idle' && total > 0 && (ready + finished < total || ready === 0),
    canStop: phase === 'starting' || (phase === 'idle' && active),
    busy: phase !== 'idle'
  }
}
