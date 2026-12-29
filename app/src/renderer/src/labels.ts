// Names shown for projects and sessions.

import type {
  Color, AgentStatus, OpenKind, Project, RequestChange, RequestedItem, ServiceRequest, Session, SessionKind } from '../../shared/api'
import type { ContainerStatus } from './state/containers'
import type { EnvironmentState, ItemStatus, ItemView } from './state/environments'
import { type ServiceStatus, serviceStatus } from './state/services'

export const kindNames: Record<SessionKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  shell: 'Terminal',
  service: 'Serviço',
  logs: 'Logs'
}

export const statusNames: Record<AgentStatus, string> = {
  needs: 'Precisa de você',
  working: 'Trabalhando',
  done: 'Pronto para revisar',
  failed: 'Falhou',
  idle: 'Parado'
}

export const serviceStatusNames: Record<ServiceStatus, string> = {
  running: 'Rodando',
  stopping: 'Parando',
  stopped: 'Parado',
  failed: 'Falhou'
}

export const containerStatusNames: Record<ContainerStatus, string> = {
  running: 'Rodando',
  starting: 'Iniciando',
  unhealthy: 'Com problema',
  paused: 'Pausado',
  restarting: 'Reiniciando',
  stopping: 'Parando',
  stopped: 'Parado',
  failed: 'Falhou'
}

export const itemStatusNames: Record<ItemStatus, string> = {
  ...containerStatusNames,
  waiting: 'Esperando',
  blocked: 'Bloqueado'
}

/** How an environment is, beside its name. */
export function environmentLabel({ status, ready, finished, total, failed, blocked, active }: EnvironmentState): string {
  if (status === 'starting') return `Iniciando, ${ready + finished} de ${total}`
  if (status === 'stopping') return 'Parando'
  if (total === 0) return 'Sem itens'
  // One that had only to end is not missing.
  const due = total - finished
  const progress = `${ready} de ${due}`
  const rest = ready > 0 ? `, ${progress} rodando` : ''
  if (failed.length > 0) return `${failed.length} com falha${rest}`
  if (blocked.length > 0) return `${blocked.length} sem iniciar${rest}`
  if (ready > 0 && ready === due) return 'Rodando'
  return active ? `${progress} rodando` : 'Parado'
}

export const changeNames: Record<RequestChange, string> = { new: 'Novo', changed: 'Muda', same: 'Sem mudança' }

/** `2 serviços e 1 contêiner` */
export function requestSizeLabel(items: RequestedItem[]): string {
  const containers = items.filter(({ type }) => type === 'container').length
  const services = items.length - containers
  return [
    services > 0 ? `${services} ${services === 1 ? 'serviço' : 'serviços'}` : '',
    containers > 0 ? `${containers} ${containers === 1 ? 'contêiner' : 'contêineres'}` : ''
  ]
    .filter(Boolean)
    .join(' e ')
}

/** What a session waits for the person to allow. */
export const requestLabel = ({ agent, items }: ServiceRequest, { title }: Session): string =>
  `${agent ? kindNames[agent] : title} pede para iniciar ${requestSizeLabel(items)}`

/** `api, worker e web` */
export const listLabel = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} e ${names.at(-1)}`

/** Of what is about to be deleted. */
export const leavesLabel = (environments: string[], many = false): string =>
  `${many ? 'Eles saem' : 'Ele sai'} ${environments.length === 1 ? 'do ambiente' : 'dos ambientes'} ${listLabel(environments)}.`

/** `waiting` are the names of those that depend on it. */
export function removeItemQuestion(environment: string, { name, target }: Pick<ItemView, 'name' | 'target'>, waiting: string[]): string {
  const kind = target.type === 'service' ? 'O serviço continua' : 'O contêiner, se existir, continua'
  const others = waiting.length === 0 ? '' : ` ${listLabel(waiting)} ${waiting.length === 1 ? 'deixa' : 'deixam'} de esperar por ele.`
  return `Remover ${name} do ambiente ${environment}? ${kind} como está.${others}`
}

/** What runs in a session: a terminal is its agent while there is one. */
export const shownKind = ({ kind, agent }: Session): SessionKind => agent?.name ?? kind

/** In the order they are offered. */
export const kinds: OpenKind[] = ['claude', 'codex', 'shell']

/** For a project that shares its name: the end of its path that sets it apart. */
export function folderHint(project: Project, projects: Project[]): string | undefined {
  const parents = ({ path }: Project) => path.split(/[\\/]/).filter(Boolean).slice(0, -1)
  const own = parents(project)
  const others = projects.filter(({ id, name }) => id !== project.id && name === project.name).map(parents)
  if (others.length === 0) return undefined
  let count = 1
  const hint = (folders: string[]) => folders.slice(-count).join('/')
  while (count < own.length && others.some((other) => hint(other) === hint(own))) count += 1
  return hint(own) || project.path
}

/** Short, for the list. */
export function exitLabel({ exitCode }: Session): string {
  return exitCode === null ? 'encerrada' : `código ${exitCode}`
}

export function exitDescription({ exitCode }: Session): string {
  return exitCode === null ? 'Encerrada' : `Encerrada, código ${exitCode}`
}

/** What there is to know of a session besides its title, in a few words. */
export function sessionNotes(session: Session): string[] {
  const { kind, agent, status, exitCode } = session
  if (kind === 'service') {
    const service = serviceStatus(session)
    return [serviceStatusNames[service], service === 'failed' && exitCode !== null ? `código ${exitCode}` : ''].filter(Boolean)
  }
  return [agent ? statusNames[agent.status] : '', status === 'exited' ? exitDescription(session) : ''].filter(Boolean)
}

/** Of the CPU. */
export const percentLabel = (percent: number): string => `${Math.round(percent)}%`

const MB = 1024 * 1024
const oneDecimal = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })

export function memoryLabel(bytes: number): string {
  // What would be written as 1024 MB.
  if (bytes < 1023.5 * MB) return `${Math.round(bytes / MB)} MB`
  return `${oneDecimal.format(bytes / (1024 * MB))} GB`
}

/** As `11,2 de 32 GB`. */
export function memoryOfLabel(used: number, total: number): string {
  const gigabytes = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 })
  return `${gigabytes.format(used / (1024 * MB))} de ${gigabytes.format(total / (1024 * MB))} GB`
}

export function servicesElsewhereLabel({ running, failed }: { running: number; failed: number }): string {
  const parts = [running > 0 ? `${running} rodando` : '', failed > 0 ? `${failed} com falha` : ''].filter(Boolean)
  // The noun goes once, after the first number.
  const text = parts.join(' e ').replace(/^(\d+)/, (count) => `${count} ${count === '1' ? 'serviço' : 'serviços'}`)
  return `${text} em outra área`
}

export const waitingLabel = (count: number): string =>
  count === 1 ? '1 sessão precisa de você' : `${count} sessões precisam de você`

const words = ['', 'Uma', 'Duas', 'Três', 'Quatro', 'Cinco', 'Seis']

export const projectsLabel = (count: number): string => `${count} ${count === 1 ? 'projeto' : 'projetos'}`

export const waitingElsewhereLabel = (count: number): string =>
  `${count} ${count === 1 ? 'sessão espera' : 'sessões esperam'} você em outra área`

const needing = (sessions: Session[]) => sessions.filter(({ agent }) => agent?.status === 'needs').length

/**
 * What to know first, given the sessions with an agent, of a single area or of
 * all. It says nothing that the agents did not tell. Others may wait too.
 */
export function headline(sessions: Session[], ofArea = false, waiting = needing(sessions)): string {
  const here = ofArea ? ' nesta área' : ''
  const count = (status: AgentStatus) => sessions.filter(({ agent }) => agent?.status === status).length
  if (waiting > 0) return `${words[waiting] ?? waiting} ${waiting === 1 ? 'sessão espera' : 'sessões esperam'} você`
  if (sessions.length === 0) return `Nenhum agent aberto${here}.`
  const working = count('working')
  if (working === 1) return `Nada espera você${here}. Um agent segue trabalhando.`
  if (working > 1) return `Nada espera você${here}. Os agents seguem trabalhando.`
  const silent = sessions.filter(({ agent }) => !agent).length
  if (silent === sessions.length) return 'Ainda não há status dos agents abertos.'
  return silent > 0 ? `Nada espera você${here}.` : `Nada espera você${here}. Nenhum agent está trabalhando.`
}

/** What happens in a project, given its sessions with an agent. Others may wait too. */
export function activity(sessions: Session[], waiting = needing(sessions)): string {
  const count = (status: AgentStatus) => sessions.filter(({ agent }) => agent?.status === status).length
  const working = count('working')
  if (working > 0) return working === 1 ? '1 agent trabalhando' : `${working} agents trabalhando`
  if (waiting > 0) return 'Esperando você'
  if (count('failed') > 0) return 'Falhou'
  if (count('done') > 0) return `${count('done')} para revisar`
  if (sessions.length > 0) return sessions.length === 1 ? '1 agent aberto' : `${sessions.length} agents abertos`
  return 'Sem agents'
}

const MINUTE = 60_000

/** For how long something has been as it is. */
export function elapsed(since: number, now: number): string {
  const minutes = Math.floor((now - since) / MINUTE)
  if (minutes < 1) return 'agora'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`
}

/** Before an update that ends the sessions that are running. */
export function updateQuestion(running: number): string {
  if (running === 1) return 'Atualizar encerra 1 sessão em andamento. Ela não pode ser recuperada.'
  return `Atualizar encerra ${running} sessões em andamento. Elas não podem ser recuperadas.`
}

export const colorNames: Record<Color, string> = {
  red: 'Vermelho',
  orange: 'Laranja',
  yellow: 'Amarelo',
  green: 'Verde',
  blue: 'Azul',
  purple: 'Roxo'
}
