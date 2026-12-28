// What the agents ask to start: what comes with it, and where it shows once the
// person allows it.

import type { Detected, Project, RequestedItem, Service, ServiceRequest } from '../../../shared/api'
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

type Known = Pick<State, 'projects' | 'services' | 'environments'>

/** The whole path of where it runs. */
export function folderOf(
  { projects }: Pick<State, 'projects'>,
  { projectId, folder }: Pick<Service, 'projectId' | 'folder'>
): string {
  const root = projects.find(({ id }) => id === projectId)?.path ?? ''
  return folder ? `${root.replace(/\/+$/, '')}/${folder}` : root
}

/** From the folder of the project, or null if it is out of it. */
export function folderInside({ path }: Project, folder: string): string | null {
  const root = path.replace(/\/+$/, '')
  if (folder === root || folder === path) return ''
  return folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : null
}

/** What it was started with, or else what it says that it is, which may be anything. */
export const detectedLabel = ({ command, title }: Detected): string => command ?? title

/** The service is this item, as it is now or as it was before the request. */
const isItem = (state: Known, service: Service, { type, name, folder, previous }: RequestedItem): boolean => {
  const own = folderOf(state, service)
  return type === 'service' && service.name === name && (own === folder || own === previous?.folder)
}

const environmentOf = ({ environments }: Known, { environment }: ServiceRequest) =>
  environment === null ? undefined : environments?.find(({ name }) => name === environment)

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
