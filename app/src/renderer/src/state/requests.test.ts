import { describe, expect, it } from 'vitest'
import {
  containerItem,
  environment,
  project,
  requestedItem,
  service,
  serviceItem,
  serviceRequest
} from '../test-support/fake-termo'
import { folderInside, keepSame, othersIn, placeOfServices } from './requests'
import type { State } from './store'

const api = service('api', 'loja', { folder: 'back', port: 3000 })
const site = service('site', 'blog', { folder: '' })
const loja = environment('e', [containerItem('db', 'loja'), serviceItem('api', 'db'), serviceItem('site')], 'Loja')
const state = (more: Partial<State> = {}) =>
  ({
    projects: [project('loja'), project('blog')],
    services: [api, site],
    containers: [],
    sessions: [],
    starting: [],
    environments: [loja],
    environmentProgress: [],
    ...more
  }) as unknown as State

describe('the list of the requests', () => {
  it('keeps as they were those that did not change, for the others to be told', () => {
    const before = [serviceRequest('a', 1, [requestedItem('api')]), serviceRequest('b', 2, [requestedItem('web')])]
    const now = structuredClone(before)
    now[1]!.items[0]!.command = 'rm -rf .'
    const kept = keepSame(before, now)
    expect(kept[0]).toBe(before[0])
    expect(kept[1]).toBe(now[1])
    expect(keepSame(before, [])).toEqual([])
  })
})

describe('what starts besides what was asked for', () => {
  const asked = (...items: Parameters<typeof serviceRequest>[2]) => serviceRequest('r', 1, items, { environment: 'Loja' })
  const names = (request: ReturnType<typeof asked>, more: Partial<State> = {}) =>
    othersIn(state(more), request).map(({ name }) => name)

  it('is the rest of the environment', () => {
    expect(names(asked(requestedItem('worker')))).toEqual(['db', 'api', 'site'])
    expect(names(asked(requestedItem('api', { folder: '/work/loja/back' })))).toEqual(['db', 'site'])
    // In another folder it is another one with the same name.
    expect(names(asked(requestedItem('api')))).toEqual(['db', 'api', 'site'])
  })

  it('leaves out one whose folder the request changes', () => {
    const previous = { command: 'x', folder: '/work/loja/back', port: null }
    expect(names(asked(requestedItem('api', { change: 'changed', previous })))).toEqual(['db', 'site'])
  })

  it('knows a container by its files, given or not', () => {
    const db = (files: string[]) => requestedItem('db', { type: 'container', command: null, files })
    expect(names(asked(db([])))).toEqual(['api', 'site'])
    expect(names(asked(db(['/work/loja/compose.yaml'])))).toEqual(['api', 'site'])
    expect(names(asked(db(['/work/loja/other.yaml'])))).toEqual(['db', 'api', 'site'])
  })

  it('is nothing without an environment that exists', () => {
    expect(names({ ...asked(requestedItem('x')), environment: null })).toEqual([])
    expect(names({ ...asked(requestedItem('x')), environment: 'Outro' })).toEqual([])
    expect(names(asked(requestedItem('x')), { environments: null })).toEqual([])
  })
})

describe('where what was accepted shows', () => {
  it('is its environment, or the first of its services', () => {
    const items = [requestedItem('novo'), requestedItem('api', { folder: '/work/loja/back' })]
    expect(placeOfServices(state(), serviceRequest('r', 1, items, { environment: 'Loja' }))).toEqual({ environment: 'e' })
    expect(placeOfServices(state(), serviceRequest('r', 1, items))).toEqual({ service: 'api' })
    expect(placeOfServices(state(), serviceRequest('r', 1, [requestedItem('novo')]))).toBeNull()
    expect(placeOfServices(state(), serviceRequest('r', 1, items, { environment: 'Outro' }))).toBeNull()
  })
})

it('tells where a folder is in its project, if it is', () => {
  const inside = (folder: string, path = '/work/loja') => folderInside(project('loja', path), folder)
  expect([inside('/work/loja'), inside('/work/loja/a/b'), inside('/work/loja/a', '/work/loja/')]).toEqual(['', 'a/b', 'a'])
  expect([inside('/work/loja2'), inside('/work')]).toEqual([null, null])
})
