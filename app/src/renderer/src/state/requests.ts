// What the agents ask to start: what comes with it, and where it shows once the
// person allows it.

import type { Project, RequestedItem, Service, ServiceRequest } from '../../../shared/api'
import { type ItemView, sameContainer, viewsOf } from './environments'
import type { State } from './store'

/** The new list, with the objects of the old one for what is the same: only what changed is another. */
export function keepSame(before: ServiceRequest[], now: ServiceRequest[]): ServiceRequest[] {
  return now.map((request) => {
    const old = before.find(({ id }) => id === request.id)
    return old && JSON.stringify(old) === JSON.stringify(request) ? old : request
  })
}

export const requestOf = (requests: ServiceRequest[], sessionId: number): ServiceRequest | undefined =>
  requests.find((request) => request.sessionId === sessionId)

type Known = Parameters<typeof viewsOf>[0]

/** The whole path of where it runs. */
export function folderOf({ projects }: Pick<State, 'projects'>, { projectId, folder }: Service): string {
  const root = projects.find(({ id }) => id === projectId)?.path ?? ''
  return folder ? `${root.replace(/\/+$/, '')}/${folder}` : root
}

/** From the folder of the project, or null if it is out of it. */
export function folderInside({ path }: Project, folder: string): string | null {
  const root = path.replace(/\/+$/, '')
  if (folder === root || folder === path) return ''
  return folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : null
}

/** The service is this item, as it is now or as it was before the request. */
const isItem = (state: Known, service: Service, { type, name, folder, previous }: RequestedItem): boolean => {
  const own = folderOf(state, service)
  return type === 'service' && service.name === name && (own === folder || own === previous?.folder)
}

const environmentOf = ({ environments }: Known, { environment }: ServiceRequest) =>
  environment === null ? undefined : environments?.find(({ name }) => name === environment)

/** What is already in the environment and was not asked for, which starts with it too. In doubt, it is one of them. */
export function othersIn(state: Known, request: ServiceRequest): ItemView[] {
  const environment = environmentOf(state, request)
  if (!environment) return []
  return viewsOf(state, environment).filter(({ service, target }) =>
    request.items.every((item) => {
      if (service) return !isItem(state, service, item)
      return item.type !== 'container' || target.type !== 'container' || !sameContainer(target, { ...item, service: item.name })
    })
  )
}

/** Null while the engine has none of it. */
export function placeOfServices(
  state: Known,
  request: ServiceRequest
): { environment: string } | { service: string } | null {
  if (request.environment !== null) {
    const environment = environmentOf(state, request)
    return environment ? { environment: environment.id } : null
  }
  for (const item of request.items) {
    const service = state.services?.find((service) => isItem(state, service, item))
    if (service) return { service: service.id }
  }
  return null
}
