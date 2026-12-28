// The services of the projects: what each one is doing, and the names they get.

import type { Project, Service, Session } from '../../../shared/api'

export const MAX_SERVICE_NAME = 40
export const MAX_COMMAND = 1000

export type ServiceStatus = 'running' | 'stopping' | 'stopped' | 'failed'

/** Given its session, which it does not have before the first start. */
export function serviceStatus(session: Session | undefined): ServiceStatus {
  if (!session) return 'stopped'
  if (session.status === 'running') return session.stopping ? 'stopping' : 'running'
  return session.stopped ? 'stopped' : 'failed'
}

/** An engine never has two of them. */
export const sessionOf = (sessions: Session[], serviceId: string): Session | undefined =>
  sessions.find((session) => session.serviceId === serviceId)

export const servicesOf = (services: Service[] | null, projectId: string | null): Service[] =>
  services?.filter((service) => service.projectId === projectId) ?? []

/** How many services at work, or that failed, are not of these projects. */
export function activeElsewhere(services: Service[] | null, sessions: Session[], shown: Project[]) {
  const others = services?.filter(({ projectId }) => shown.every(({ id }) => id !== projectId)) ?? []
  const statuses = others.map(({ id }) => serviceStatus(sessionOf(sessions, id)))
  return {
    running: statuses.filter((status) => status === 'running' || status === 'stopping').length,
    failed: statuses.filter((status) => status === 'failed').length
  }
}

/** What runs other things, whose names say more. */
const runners = new Set(
  'npm pnpm yarn bun deno npx make just task cargo go uv poetry pipenv node tsx python python3 ruby php sh bash'.split(' ')
)
const connectives = new Set(['run', 'exec', 'env', 'sudo'])

/** A name for who gives none: `dev` for `npm run dev`. */
export function nameFromCommand(command: string): string {
  // Of `cd web && npm run dev`, what stays.
  const last = command.split(/&&|;/).findLast((part) => part.trim() !== '') ?? ''
  const words = last
    .trim()
    .split(/\s+/)
    .map((word) => word.replaceAll(/["']/g, ''))
    // The variables that come before a command.
    .filter((word) => word !== '' && !/^\w+=/.test(word))
  const meant = words.filter((word) => !word.startsWith('-') && !connectives.has(word))
  const short = (word = '') => word.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  const program = short(meant[0])
  const name = (runners.has(program) && short(meant[1]).replace(/\.(m?[jt]s|cjs|py|rb|sh|php|go)$/, '')) || program
  return [...name].slice(0, MAX_SERVICE_NAME).join('') || 'serviço'
}

/** As it is typed. */
export interface TypedPlace {
  folder: string
  port: string
}

/** What is wrong with it, or what it means. The engine has the same rules. */
export function readPlace({ folder, port }: TypedPlace): { folder: string; port: number | null } | { problem: string } {
  const path = folder.trim()
  // The engine only knows what the folder is when the service starts.
  if (/^([\\/~]|[a-z]:)/i.test(path) || path.split(/[\\/]/).includes('..')) {
    return { problem: 'A pasta precisa ficar dentro do projeto. Digite só o caminho a partir dele, como web/api.' }
  }
  const number = port.trim()
  if (number === '') return { folder: path, port: null }
  if (!/^\d{1,5}$/.test(number) || Number(number) < 1 || Number(number) > 65535) {
    return { problem: 'A porta precisa ser um número de 1 a 65535.' }
  }
  return { folder: path, port: Number(number) }
}

/** Why a service cannot be like this. The engine has the same rules. */
export function serviceProblem(name: string, command: string): { field: 'name' | 'command'; message: string } | null {
  const length = (text: string) => [...text.trim()].length
  if (length(command) === 0) return { field: 'command', message: 'Digite o comando do serviço.' }
  if (length(command) > MAX_COMMAND) {
    return { field: 'command', message: `O comando pode ter até ${MAX_COMMAND} caracteres.` }
  }
  if (length(name) < 1 || length(name) > MAX_SERVICE_NAME) {
    return { field: 'name', message: `O nome precisa ter de 1 a ${MAX_SERVICE_NAME} caracteres.` }
  }
  return null
}
