// The containers of Docker Compose: what each one is doing, and how it is called.

import type { Container, Project } from '../../../shared/api'

export type ContainerStatus =
  | 'running'
  | 'starting'
  | 'unhealthy'
  | 'paused'
  | 'restarting'
  | 'stopping'
  | 'stopped'
  | 'failed'

/** What a person can do to one. */
export type ContainerVerb = 'start' | 'stop' | 'restart'

/** Of a program that ended well, or because of the signals that a stop sends. */
const STOPPED = [0, 137, 143]

/** It has not ended. */
export const isActive = ({ state }: Container): boolean => state !== 'exited'

/** It can be writing now: between two tries of Docker there is nobody to. */
export const isWriting = ({ state }: Container): boolean => state === 'running' || state === 'paused'

export function containerStatus({ state, health, exitCode }: Container): ContainerStatus {
  if (state === 'exited') return exitCode === null || STOPPED.includes(exitCode) ? 'stopped' : 'failed'
  if (state !== 'running') return state
  if (health === 'starting' || health === 'unhealthy') return health
  return 'running'
}

/** While something is being done to it, that is what matters. */
export function shownStatus(container: Container, acting: ContainerVerb | undefined): ContainerStatus {
  if (acting === undefined) return containerStatus(container)
  return ({ start: 'starting', stop: 'stopping', restart: 'restarting' } as const)[acting]
}

/** The one of its service, with its number if there may be others. */
export function containerName({ id, service }: Container): string {
  const number = id.split('/').at(-1)
  return number === undefined || number === '1' ? service : `${service} ${number}`
}

export const containersOf = (containers: Container[], projectId: string | null): Container[] =>
  projectId === null ? [] : containers.filter((container) => container.projectId === projectId)

/** As `activeElsewhere` of the services. */
export function containersElsewhere(containers: Container[], shown: Project[]) {
  const others = containers.filter(({ projectId }) => shown.every(({ id }) => id !== projectId))
  return {
    running: others.filter(isActive).length,
    failed: others.filter((container) => containerStatus(container) === 'failed').length
  }
}
