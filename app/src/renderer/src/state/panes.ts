// The rules of the pane grid, as pure functions over lists of session ids.

import type { Layout, Project, Session } from '../../../shared/api'
import { areaExists, inArea, lastProject } from './areas'

export const MAX_PANES = 4
export const MIN_SPLIT = 0.22
export const MAX_SPLIT = 0.78
export const DEFAULT_SPLIT = 0.56
export const SPLIT_STEP = 0.03

/** Adds a pane; with the grid full, it takes the place of the focused one. */
export function showSession(panes: number[], id: number, focused: number | null): number[] {
  if (panes.includes(id)) return panes
  if (panes.length < MAX_PANES) return [...panes, id]
  const place = focused === null ? -1 : panes.indexOf(focused)
  return panes.with(place, id)
}

export function hideSession(panes: number[], id: number): number[] {
  return panes.filter((other) => other !== id)
}

/** Who gets the focus when `id` leaves: the one that takes its place, or the last. */
export function neighbour(panes: number[], id: number): number | null {
  const rest = hideSession(panes, id)
  return rest[panes.indexOf(id)] ?? rest.at(-1) ?? null
}

export function swapPanes(panes: number[], a: number, b: number): number[] {
  const [from, to] = [panes.indexOf(a), panes.indexOf(b)]
  return from < 0 || to < 0 ? panes : panes.with(from, b).with(to, a)
}

/** The `grid-area` of each of `n` panes. */
export function gridAreas(n: number): string[] {
  if (n === 3) return ['1 / 1 / 3 / 2', '1 / 2 / 2 / 3', '2 / 2 / 3 / 3']
  return ['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '2 / 1 / 3 / 2', '2 / 2 / 3 / 3'].slice(0, n)
}

export type Direction = 'left' | 'right' | 'up' | 'down'

/** The pane at that side of `id`; the first one, if there are more. */
export function paneToward(panes: number[], id: number, direction: Direction): number | null {
  const places = gridAreas(panes.length).map((area) => {
    const [top, left, bottom, right] = area.split(' / ').map(Number) as [number, number, number, number]
    return { top, left, bottom, right }
  })
  const own = places[panes.indexOf(id)]
  if (!own) return null
  const at = places.findIndex(({ top, left, bottom, right }) => {
    const sameRow = top < own.bottom && bottom > own.top
    const sameColumn = left < own.right && right > own.left
    switch (direction) {
      case 'left':
        return sameRow && right === own.left
      case 'right':
        return sameRow && left === own.right
      case 'up':
        return sameColumn && bottom === own.top
      case 'down':
        return sameColumn && top === own.bottom
    }
  })
  return panes[at] ?? null
}

/** To a thousandth, so that steps do not pile up rounding errors. */
export function clampSplit(x: number): number {
  if (Number.isNaN(x)) return DEFAULT_SPLIT
  return Math.round(Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, x)) * 1000) / 1000
}

/** Takes out of the layout what no longer exists. The project on screen is always one of the area on screen. */
export function pruneLayout(layout: Layout, state: { projects: Project[]; sessions: Session[] }): Layout {
  const projects = new Set(state.projects.map(({ id }) => id))
  const owners = new Map(state.sessions.map(({ id, projectId }) => [id, projectId]))
  const panes: Layout['panes'] = {}
  for (const [projectId, ids] of Object.entries(layout.panes)) {
    const kept = [...new Set(ids)].filter((id) => owners.get(id) === projectId).slice(0, MAX_PANES)
    if (projects.has(projectId) && kept.length > 0) panes[projectId] = kept
  }
  const areaOf = (id: string | null | undefined) => state.projects.find((project) => project.id === id)?.area ?? null
  let area = layout.area != null && areaExists(state.projects, layout.area) ? layout.area : null
  let { projectId } = layout
  if (projectId === null || !projects.has(projectId)) {
    const last = area === null ? undefined : lastProject(layout, area)
    projectId = last !== undefined && areaOf(last) === area ? last : (inArea(state.projects, area)[0]?.id ?? null)
  } else if (area !== null && areaOf(projectId) !== area) {
    // The person goes on with what is on screen, and the area goes with it.
    area = areaOf(projectId)
  }
  return {
    version: 1,
    projectId,
    open: layout.open.filter((id) => projects.has(id)),
    panes,
    split: clampSplit(layout.split),
    ...(layout.order && {
      order: Object.fromEntries(Object.entries(layout.order).filter(([id]) => projects.has(id)))
    }),
    // As they were, missing, in a layout from before there were areas.
    ...(layout.area !== undefined && { area }),
    ...(layout.areaProjects && {
      areaProjects: Object.fromEntries(Object.entries(layout.areaProjects).filter(([name, id]) => areaOf(id) === name))
    })
  }
}
