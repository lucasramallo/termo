// Names shown for projects and sessions.

import type { AgentStatus, Project, Session, SessionKind } from '../../shared/api'

export const kindNames: Record<SessionKind, string> = { claude: 'Claude Code', codex: 'Codex', shell: 'Terminal' }

export const statusNames: Record<AgentStatus, string> = {
  needs: 'Precisa de você',
  working: 'Trabalhando',
  done: 'Pronto para revisar',
  failed: 'Falhou',
  idle: 'Parado'
}

/** What runs in a session: a terminal is its agent while there is one. */
export const shownKind = ({ kind, agent }: Session): SessionKind => agent?.name ?? kind

/** In the order they are offered. */
export const kinds: SessionKind[] = ['claude', 'codex', 'shell']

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
