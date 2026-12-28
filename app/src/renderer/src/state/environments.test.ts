import { describe, expect, it } from 'vitest'
import type { Container, ItemProgress, ItemTarget } from '../../../shared/api'
import { environmentLabel } from '../labels'
import {
  container,
  containerItem,
  environment,
  project,
  projectsIn,
  service,
  serviceItem,
  serviceSession
} from '../test-support/fake-termo'
import {
  containerOf,
  environmentsOf,
  environmentState,
  environmentsWith,
  idsIn,
  itemStatus,
  type ItemView,
  shownEnvironments
} from './environments'
import type { State } from './store'

const api = service('api', 'loja', { port: 3000 })
const site = service('site', 'blog')
const db = container('db', 'loja')
const loja = environment('e', [serviceItem('api', 'db'), containerItem('db', 'loja'), serviceItem('site', 'api')], 'Loja')
const state = (more: Partial<State> = {}) =>
  ({
    projects: projectsIn({ loja: 'a', blog: 'b', solto: null }),
    services: [api, site],
    containers: [db],
    sessions: [],
    starting: [],
    environments: [loja],
    environmentProgress: [],
    layout: { version: 1, projectId: 'loja', open: [], panes: {}, split: 0.5 },
    ...more
  }) as unknown as State

describe('the container of an item', () => {
  const target = (more: Partial<ItemTarget & { type: 'container' }> = {}): ItemTarget => ({
    type: 'container',
    folder: '/work/loja',
    files: [],
    service: 'db',
    ...more
  })
  const find = (item: ItemTarget, ...containers: Container[]) => containerOf(item, containers)?.id

  it('is of the same service, folder and files', () => {
    expect(find(target(), db)).toBe(db.id)
    expect(find(target({ folder: '/work/loja/' }), db)).toBe(db.id)
    expect(find(target({ files: ['compose.yaml'] }), db)).toBe(db.id)
    expect(find(target({ files: ['./x/../compose.yaml'] }), db)).toBe(db.id)
    expect(find(target({ files: ['other.yaml'] }), db)).toBeUndefined()
    expect(find(target({ service: 'cache' }), db)).toBeUndefined()
    expect(find(target({ folder: '/work' }), db)).toBeUndefined()
    expect(find({ type: 'service', serviceId: 'db' }, db)).toBeUndefined()
  })

  it('without files, is only of those that Compose reads by itself', () => {
    const other = container('db', 'loja', { files: ['/work/loja/dev.yaml'] })
    expect(find(target(), other)).toBeUndefined()
    const both = container('db', 'loja', { files: ['/work/loja/docker-compose.yml', '/work/loja/docker-compose.override.yml'] })
    expect(find(target(), both)).toBe(db.id)
  })

  it('is one that runs, if there are many', () => {
    const old = container('db', 'loja', { id: 'old/db/1', state: 'exited', exitCode: 0 })
    expect(find(target(), old, db)).toBe(db.id)
    expect(find(target(), old)).toBe('old/db/1')
  })
})

describe('the container that the engine tells of', () => {
  const other = container('db', 'loja', { id: 'other/db/1', files: ['/else/x.yaml'] })
  const found = (container?: string | null) => {
    const item: ItemProgress = { key: 'db', state: 'ready', detail: null, ...(container !== undefined && { container }) }
    const environmentProgress = [{ id: 'e', phase: 'idle' as const, items: [item] }]
    return environmentsOf(state({ containers: [db, other], environmentProgress }), 'loja')[0]!.items[1]!.container?.id
  }

  it('is the one of the item, whatever its files look like', () => {
    expect(found('other/db/1')).toBe('other/db/1')
    // Not there yet, or not told of.
    expect(found(null)).toBeUndefined()
    expect(found('gone/db/1')).toBeUndefined()
  })

  it('is looked for by an engine that does not tell', () => {
    expect(found()).toBe(db.id)
  })
})

describe('the environments of a project', () => {
  it('are those that it takes part in, with all that they have', () => {
    const [view] = environmentsOf(state({ sessions: [serviceSession(1, api)] }), 'blog')
    expect(view!.items.map(({ name, needs, project, active }) => [name, needs, project?.id, active])).toEqual([
      ['api', ['db'], 'loja', true],
      ['db', [], 'loja', true],
      ['site', ['api'], 'blog', false]
    ])
    expect(environmentsOf(state(), 'solto')).toEqual([])
    expect(environmentsOf(state(), null)).toEqual([])
    expect(environmentsOf(state({ environments: null }), 'loja')).toEqual([])
    expect(idsIn([view!])).toEqual(new Set(['api', db.id, 'site']))
  })

  it('know the project of a container that does not exist by its folder', () => {
    const inside = [project('loja'), project('back', '/work/loja/back')]
    const item = { ...containerItem('db', 'loja'), folder: '/work/loja/back/infra', files: [] }
    const known = { projects: inside, containers: [], environments: [environment('e', [item])] }
    expect(environmentsOf(state(known), 'back')).toHaveLength(1)
    expect(environmentsOf(state(known), 'loja')).toEqual([])
    // As text, `/work/loja` also begins `/work/loja2`.
    const beside = { ...known, environments: [environment('e', [{ ...item, folder: '/work/loja2' }])] }
    expect(environmentsOf(state(beside), 'loja')).toEqual([])
  })

  it('show by the projects of the area, or all of them without one', () => {
    const away = container('db', null, { folder: '/away', files: ['/away/compose.yaml'] })
    const item = { ...containerItem('db', 'loja'), folder: '/away', files: [] }
    const all = { environments: [loja, environment('f', [item])], containers: [db, away] }
    const inArea = (area: string | null) =>
      shownEnvironments(state({ ...all, layout: { ...state().layout, area } })).map(({ environment }) => environment.id)
    expect(inArea(null)).toEqual(['e', 'f'])
    expect(inArea('b')).toEqual(['e'])
  })

  it('are told apart by the services that they would lose', () => {
    const two = state({ environments: [loja, environment('f', [serviceItem('site')], 'Blog')] })
    expect(environmentsWith(two, [api])).toEqual(['Loja'])
    expect(environmentsWith(two, [api, site])).toEqual(['Loja', 'Blog'])
    expect(environmentsWith(two, [])).toEqual([])
    expect(environmentsWith(state({ environments: null }), [api])).toEqual([])
  })
})

describe('how it goes', () => {
  const item = (progress?: Partial<ItemProgress>) =>
    ({ progress: progress && { key: 'a', state: 'stopped', detail: null, ...progress } }) as ItemView

  it('an item is as its environment says, unless it is about to change by itself', () => {
    expect(itemStatus(item(), 'running')).toBe('running')
    expect(itemStatus(item(), undefined)).toBe('stopped')
    expect(itemStatus(item({ state: 'ready' }), 'running')).toBe('running')
    expect(itemStatus(item({ state: 'starting' }), 'running')).toBe('starting')
    expect(itemStatus(item({ state: 'blocked' }), 'stopped')).toBe('blocked')
    expect(itemStatus(item({ state: 'ready' }), 'stopping')).toBe('stopping')
    expect(itemStatus(item({ state: 'ready' }), 'unhealthy')).toBe('unhealthy')
  })

  const now = (phase: 'idle' | 'starting' | 'stopping', states: ItemProgress['state'][], running: string[] = [], ofDb?: string) => {
    const keys = ['api', 'db', 'site']
    const items = states.map((state, index) => ({ key: keys[index]!, state, detail: null, ...(index === 1 && ofDb && { code: ofDb }) }))
    const sessions = [api, site].filter(({ id }) => running.includes(id)).map((each, index) => serviceSession(index, each))
    const containers = running.includes('db') ? [db] : []
    const [view] = environmentsOf(state({ environmentProgress: [{ id: 'e', phase, items }], sessions, containers }), 'loja')
    const { canStart, canStop, status, ...rest } = environmentState(view!)
    return [status, canStart, canStop, environmentLabel({ canStart, canStop, status, ...rest })]
  }

  it('offers what makes sense for the phase and for what runs', () => {
    expect(now('idle', ['stopped', 'stopped', 'stopped'])).toEqual(['stopped', true, false, 'Parado'])
    expect(now('idle', ['stopped', 'ready', 'stopped'], ['db'])).toEqual(['running', true, true, '1 de 3 rodando'])
    expect(now('idle', ['ready', 'ready', 'ready'], ['api', 'db', 'site'])).toEqual(['running', false, true, 'Rodando'])
    expect(now('starting', ['waiting', 'starting', 'waiting'])).toEqual(['starting', false, true, 'Iniciando, 0 de 3'])
    expect(now('stopping', ['ready', 'ready', 'stopped'], ['api'])).toEqual(['stopping', false, false, 'Parando'])
    expect(now('idle', ['failed', 'ready', 'blocked'], ['db'])).toEqual([
      'failed',
      true,
      true,
      '1 com falha, 1 de 3 rodando'
    ])
    // It runs without having become ready.
    expect(now('idle', ['failed', 'stopped', 'stopped'], ['api'])).toEqual(['failed', true, true, '1 com falha'])
    expect(now('idle', ['blocked', 'stopped', 'stopped'])).toEqual(['failed', true, false, '1 sem iniciar'])
  })

  it('misses nothing of one that had only to end', () => {
    const ended = 'finished'
    expect(now('idle', ['ready', 'stopped', 'ready'], ['api', 'site'], ended)).toEqual(['running', false, true, 'Rodando'])
    expect(now('starting', ['waiting', 'stopped', 'waiting'], [], ended)).toEqual(['starting', false, true, 'Iniciando, 1 de 3'])
    expect(now('idle', ['stopped', 'stopped', 'ready'], ['site'], ended)).toEqual(['running', true, true, '1 de 2 rodando'])
    expect(now('idle', ['stopped', 'stopped', 'stopped'], [], ended)).toEqual(['stopped', true, false, 'Parado'])
    // Or one that has only those.
    const [view] = environmentsOf(state({ environments: [environment('e', [containerItem('db', 'loja')])], containers: [] }), 'loja')
    const items = view!.items.map((each) => ({ ...each, ...item({ code: ended }) }))
    const only = environmentState({ ...view!, items })
    expect([only.canStart, only.canStop, environmentLabel(only)]).toEqual([true, false, 'Parado'])
  })

  it('has nothing to do without items', () => {
    const empty = { environment: environment('e', []), items: [], progress: undefined }
    expect(environmentState(empty)).toMatchObject({ status: 'stopped', canStart: false, canStop: false })
    expect(environmentLabel(environmentState(empty))).toBe('Sem itens')
  })
})
