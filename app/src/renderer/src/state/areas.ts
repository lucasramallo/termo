// The areas that separate the projects. An area is only a name that its
// projects have: there is none without a project.

import type { Layout, Project, ServiceRequest, Session } from '../../../shared/api'
import { waitingSessions } from './attention'

export const MAX_AREA_NAME = 40

/** An engine from before the areas does not send them. Without projects there is no telling. */
export const knowsAreas = (projects: Project[]): boolean =>
  projects.length > 0 && projects.every(({ area }) => area !== undefined)

const { compare } = new Intl.Collator('pt-BR', { numeric: true })

/** In alphabetical order, with the numbers in theirs. */
export function listAreas(projects: Project[]): { name: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const { area } of projects) if (area != null) counts.set(area, (counts.get(area) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => compare(a.name, b.name))
}

export const areaExists = (projects: Project[], name: string): boolean => projects.some(({ area }) => area === name)

/** The projects of an area. Without one, all of them. */
export const inArea = (projects: Project[], area: string | null | undefined): Project[] =>
  area == null ? projects : projects.filter((project) => project.area === area)

/** How many sessions wait for the person in what the area leaves out. */
export function waitingElsewhere(
  sessions: Session[],
  projects: Project[],
  area: string | null | undefined,
  requests?: ServiceRequest[]
): number {
  const shown = new Set(inArea(projects, area).map(({ id }) => id))
  return waitingSessions(sessions, requests).filter(({ projectId }) => !shown.has(projectId)).length
}

/** Why an area cannot have this name, in place of the one it has, if any. The engine has the same rules. */
export function areaProblem(projects: Project[], name: string, previous?: string): string | null {
  const wanted = name.trim()
  const { length } = [...wanted]
  if (length < 1 || length > MAX_AREA_NAME) return `O nome da área precisa ter de 1 a ${MAX_AREA_NAME} caracteres.`
  if (/[\p{Cc}\u2028\u2029]/u.test(wanted)) return 'O nome da área precisa ficar em uma só linha.'
  const taken = listAreas(projects).some(
    (area) => area.name !== previous && area.name.toLowerCase() === wanted.toLowerCase()
  )
  return taken ? 'Já existe uma área com esse nome.' : null
}

/** The last project used in an area, if there was one. Any text may be the name of an area. */
export function lastProject({ areaProjects = {} }: Layout, area: string): string | undefined {
  return Object.hasOwn(areaProjects, area) ? areaProjects[area] : undefined
}

/**
 * The name that an area got in one change of the engine. A change touches one
 * area only: if one is gone and another is new, they are the same one.
 */
export function newNameOf(area: string, before: Project[], after: Project[]): string | undefined {
  if (!areaExists(before, area) || areaExists(after, area)) return undefined
  return listAreas(after).find(({ name }) => !areaExists(before, name))?.name
}

/** The layout after a change of the engine, with an area that got another name under it. */
export function followRename(layout: Layout, before: Project[], after: Project[]): Layout {
  if (before === after) return layout
  const follow = (area: string) => newNameOf(area, before, after) ?? area
  const { area, areaProjects } = layout
  return {
    ...layout,
    ...(area != null && { area: follow(area) }),
    ...(areaProjects && {
      areaProjects: Object.fromEntries(Object.entries(areaProjects).map(([name, id]) => [follow(name), id]))
    })
  }
}
