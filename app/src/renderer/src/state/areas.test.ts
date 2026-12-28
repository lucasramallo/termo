import { describe, expect, it } from 'vitest'
import type { Layout, Project } from '../../../shared/api'
import { project, projectsIn, session, withAgent } from '../test-support/fake-termo'
import { areaProblem, followRename, inArea, knowsAreas, listAreas, waitingElsewhere } from './areas'

const projects = projectsIn({ api: 'Essentia', site: 'essência', notas: null, web: 'Essentia', blog: 'Álbum' })
const ids = (some: Project[]) => some.map(({ id }) => id)

it('knows from the projects if the engine has areas', () => {
  expect(knowsAreas(projects)).toBe(true)
  expect(knowsAreas([project('antigo')])).toBe(false)
  // Without any there is no telling, and nothing to separate either.
  expect(knowsAreas([])).toBe(false)
})

it('lists the areas in alphabetical order, with how many projects each has', () => {
  expect(listAreas(projects)).toEqual([
    { name: 'Álbum', count: 1 },
    { name: 'essência', count: 1 },
    { name: 'Essentia', count: 2 }
  ])
  expect(listAreas([project('antigo')])).toEqual([])
  const clients = projectsIn({ a: 'Cliente 10', b: 'Cliente 2' })
  expect(listAreas(clients).map(({ name }) => name)).toEqual(['Cliente 2', 'Cliente 10'])
})

it('gives the projects of an area, in their order, and all of them without one', () => {
  expect(ids(inArea(projects, 'Essentia'))).toEqual(['api', 'web'])
  expect(ids(inArea(projects, null))).toEqual(ids(projects))
  expect(ids(inArea(projects, undefined))).toEqual(ids(projects))
})

it('counts the sessions that wait outside the area, also in a project without one', () => {
  const sessions = [
    session(1, 'api', withAgent('needs')),
    session(2, 'site', withAgent('needs')),
    session(3, 'notas', withAgent('needs')),
    session(4, 'blog', withAgent('failed'))
  ]
  expect(waitingElsewhere(sessions, projects, 'Essentia')).toBe(2)
  expect(waitingElsewhere(sessions, projects, 'Álbum')).toBe(3)
  expect(waitingElsewhere(sessions, projects, null)).toBe(0)
})

describe('the name of an area', () => {
  const taken = 'Já existe uma área com esse nome.'
  const length = 'O nome da área precisa ter de 1 a 40 caracteres.'

  it.each([
    ['Nova', undefined, null],
    ['  Nova  ', undefined, null],
    ['x'.repeat(40), undefined, null],
    // Each one is two units of a string, but one character.
    ['🙂'.repeat(40), undefined, null],
    ['x'.repeat(41), undefined, length],
    ['   ', undefined, length],
    ['a\nb', undefined, 'O nome da área precisa ficar em uma só linha.'],
    ['a\u2028b', undefined, 'O nome da área precisa ficar em uma só linha.'],
    // Also the very same name: the engine would take it for a change of that area.
    ['Essentia', undefined, taken],
    [' ESSENTIA ', undefined, taken],
    ['álbum', undefined, taken],
    ['ESSENTIA', 'Essentia', null],
    ['Essentia', 'Essentia', null],
    ['álbum', 'Essentia', taken]
  ])('%j, in place of %j: %j', (name, previous, problem) => {
    expect(areaProblem(projects, name, previous)).toBe(problem)
  })
})

describe('following a change of areas', () => {
  const layout = (change: Partial<Layout>): Layout => ({
    version: 1,
    projectId: 'a',
    open: [],
    panes: {},
    split: 0.5,
    ...change
  })
  const before = projectsIn({ a: 'X', b: 'X', c: 'Y', d: null })
  const follow = (after: Record<string, string | null>, change: Partial<Layout> = { area: 'X' }) =>
    followRename(layout(change), before, projectsIn(after))

  it('goes with an area that has another name, even with other projects', () => {
    expect(follow({ a: 'Z', b: 'Z', c: 'Y', d: null }).area).toBe('Z')
    expect(follow({ a: 'x', b: null, c: 'Y', d: null }).area).toBe('x')
    expect(follow({ a: null, b: null, c: 'Y', d: 'Z' }).area).toBe('Z')
  })

  it('takes the last projects along', () => {
    const areaProjects = { X: 'b', Y: 'c' }
    expect(follow({ a: 'Z', b: 'Z', c: 'Y', d: null }, { areaProjects }).areaProjects).toEqual({ Z: 'b', Y: 'c' })
  })

  it('leaves the rest as it is', () => {
    // Another one is new, or X was deleted, or its projects went to one that was there.
    for (const after of [
      { a: 'X', b: 'Z', c: 'Y', d: null },
      { a: null, b: null, c: 'Y', d: null },
      { a: 'Y', b: 'Y', c: 'Y', d: null }
    ]) {
      expect(follow(after).area).toBe('X')
    }
  })
})
