import { describe, expect, it } from 'vitest'
import type { Layout, Project, Session } from '../../../shared/api'
import { clampSplit, gridAreas, hideSession, neighbour, paneToward, pruneLayout, showSession, swapPanes } from './panes'

describe('showSession', () => {
  it('adds up to four panes', () => {
    expect(showSession([], 1, null)).toEqual([1])
    expect(showSession([1, 2, 3], 4, 1)).toEqual([1, 2, 3, 4])
  })

  it('leaves a session that is already shown where it is', () => {
    expect(showSession([1, 2, 3, 4], 3, 1)).toEqual([1, 2, 3, 4])
  })

  it('puts the fifth in the place of the focused one', () => {
    expect(showSession([1, 2, 3, 4], 5, 2)).toEqual([1, 5, 3, 4])
  })

  it('puts the fifth in the last place without a focused one', () => {
    expect(showSession([1, 2, 3, 4], 5, null)).toEqual([1, 2, 3, 5])
    expect(showSession([1, 2, 3, 4], 5, 9)).toEqual([1, 2, 3, 5])
  })
})

it('hideSession takes only that session out', () => {
  expect(hideSession([1, 2, 3], 2)).toEqual([1, 3])
  expect(hideSession([1, 2, 3], 9)).toEqual([1, 2, 3])
})

it('neighbour gives the pane that takes the place, or the new last one', () => {
  expect(neighbour([1, 2, 3], 2)).toBe(3)
  expect(neighbour([1, 2, 3], 3)).toBe(2)
  expect(neighbour([1], 1)).toBeNull()
})

it('swapPanes exchanges two places, and ignores a session that is not shown', () => {
  expect(swapPanes([1, 2, 3], 1, 3)).toEqual([3, 2, 1])
  expect(swapPanes([1, 2, 3], 9, 3)).toEqual([1, 2, 3])
})

it('gridAreas follows the prototype', () => {
  expect(gridAreas(0)).toEqual([])
  expect(gridAreas(1)).toEqual(['1 / 1 / 2 / 2'])
  expect(gridAreas(2)).toEqual(['1 / 1 / 2 / 2', '1 / 2 / 2 / 3'])
  expect(gridAreas(3)).toEqual(['1 / 1 / 3 / 2', '1 / 2 / 2 / 3', '2 / 2 / 3 / 3'])
  expect(gridAreas(4)).toEqual(['1 / 1 / 2 / 2', '1 / 2 / 2 / 3', '2 / 1 / 3 / 2', '2 / 2 / 3 / 3'])
})

describe('paneToward', () => {
  /** What is to the left, above, below and to the right of each pane. */
  const around = (panes: number[]) =>
    panes.map((id) => (['left', 'up', 'down', 'right'] as const).map((direction) => paneToward(panes, id, direction)))

  it('finds nothing around one alone, or one that is not there', () => {
    expect(around([7])).toEqual([[null, null, null, null]])
    expect(paneToward([7, 8], 9, 'left')).toBeNull()
    expect(paneToward([], 9, 'left')).toBeNull()
  })

  it('goes by the places in the grid', () => {
    expect(around([7, 8])).toEqual([
      [null, null, null, 8],
      [7, null, null, null]
    ])
    // From the tall one, to the first of the other column.
    expect(around([7, 8, 9])).toEqual([
      [null, null, null, 8],
      [7, null, 9, null],
      [7, 8, null, null]
    ])
    expect(around([6, 7, 8, 9])).toEqual([
      [null, null, 8, 7],
      [6, null, 9, null],
      [null, 6, null, 9],
      [8, 7, null, null]
    ])
  })
})

it('clampSplit stays between 0.22 and 0.78', () => {
  expect(clampSplit(0)).toBe(0.22)
  expect(clampSplit(1)).toBe(0.78)
  expect(clampSplit(0.56 + 0.03)).toBe(0.59)
  expect(clampSplit(NaN)).toBe(0.56)
})

describe('pruneLayout', () => {
  const project = (id: string): Project => ({ id, name: id, path: `/${id}`, color: '#4f9dff' })
  const session = (id: number, projectId: string) => ({ id, projectId }) as Session
  const state = { projects: [project('a'), project('b')], sessions: [session(1, 'a'), session(2, 'a'), session(3, 'b')] }
  const layout: Layout = { version: 1, projectId: 'b', open: ['b'], panes: { a: [2, 1], b: [3] }, split: 0.4 }

  it('keeps what exists', () => {
    expect(pruneLayout(layout, state)).toEqual(layout)
  })

  it('drops sessions that do not exist, belong to another project or are repeated', () => {
    expect(pruneLayout({ ...layout, panes: { a: [7, 2, 3, 2], b: [9] } }, state).panes).toEqual({ a: [2] })
  })

  it('keeps no more than four panes', () => {
    const many = [1, 2, 3, 4, 5].map((id) => session(id, 'a'))
    const pruned = pruneLayout({ ...layout, panes: { a: [1, 2, 3, 4, 5] } }, { ...state, sessions: many })
    expect(pruned.panes).toEqual({ a: [1, 2, 3, 4] })
  })

  it('drops projects that do not exist, falling back to the first one', () => {
    const pruned = pruneLayout({ ...layout, projectId: 'x', open: ['x', 'a'], panes: { x: [1] } }, state)
    expect(pruned).toMatchObject({ projectId: 'a', open: ['a'], panes: {} })
    expect(pruneLayout(layout, { projects: [], sessions: [] }).projectId).toBeNull()
  })

  describe('with areas', () => {
    const projects = [
      { ...project('a'), area: 'X' },
      { ...project('b'), area: 'Y' },
      { ...project('c'), area: 'Y' },
      { ...project('d'), area: null }
    ]
    const prune = (change: Partial<Layout>, some = projects) =>
      pruneLayout({ ...layout, ...change }, { projects: some, sessions: [] })

    it('keeps the area and the last project of each one', () => {
      const change = { area: 'Y', areaProjects: { X: 'a', Y: 'c' } }
      expect(prune(change)).toMatchObject({ projectId: 'b', ...change })
    })

    it('adds nothing to a layout from before there were areas', () => {
      expect(Object.keys(prune({})).sort()).toEqual(Object.keys(layout).sort())
    })

    it('goes back to all of them if the area is gone, or if the engine has none', () => {
      expect(prune({ area: 'Z' })).toMatchObject({ projectId: 'b', area: null })
      const old = projects.map(({ area: _, ...rest }) => rest) as typeof projects
      expect(prune({ area: 'Y', areaProjects: { Y: 'b' } }, old)).toMatchObject({ area: null, areaProjects: {} })
    })

    it('drops the last projects that are gone or in another area', () => {
      const areaProjects = { X: 'b', Y: 'gone', Z: 'a' }
      expect(prune({ areaProjects }).areaProjects).toEqual({})
    })

    it('goes with the project on screen, if it is in another area', () => {
      expect(prune({ area: 'X' })).toMatchObject({ projectId: 'b', area: 'Y' })
      expect(prune({ area: 'X', projectId: 'd' })).toMatchObject({ projectId: 'd', area: null })
    })

    it('takes the last project of the area, or its first, in place of one that is gone', () => {
      expect(prune({ area: 'Y', projectId: 'gone', areaProjects: { Y: 'c' } })).toMatchObject({ projectId: 'c', area: 'Y' })
      expect(prune({ area: 'Y', projectId: 'gone' })).toMatchObject({ projectId: 'b', area: 'Y' })
      expect(prune({ projectId: 'gone' }).projectId).toBe('a')
    })

    it('takes any name for an area', () => {
      const odd = [{ ...project('a'), area: '__proto__' }, { ...project('b'), area: 'constructor' }]
      const areaProjects = JSON.parse('{"__proto__":"a"}') as Record<string, string>
      const pruned = prune({ projectId: 'gone', area: 'constructor', areaProjects }, odd)
      expect(pruned.projectId).toBe('b')
      expect(JSON.stringify(pruned.areaProjects)).toBe('{"__proto__":"a"}')
    })
  })

  it('brings the split back within its limits', () => {
    expect(pruneLayout({ ...layout, split: 0.95 }, state).split).toBe(0.78)
  })
})
