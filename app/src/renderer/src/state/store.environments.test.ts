// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  container,
  containerItem,
  environment,
  FakeTermo,
  project,
  projectsIn,
  service,
  serviceItem,
  session
} from '../test-support/fake-termo'
import { createStore, loggedContainer, loggedService, type Store } from './store'

let termo: FakeTermo
let store: Store
const api = service('api', 'loja', { folder: '', port: null })
const site = service('site', 'blog', { folder: 'web', port: 3000 })
const db = container('db', 'loja')
const loja = environment('e', [serviceItem('api', 'db'), containerItem('db', 'loja'), serviceItem('site', 'api')], 'Loja')
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}
const state = () => store.getState()

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  termo = new FakeTermo()
  termo.settings = { codexOwnProcess: true, autoServices: true }
  termo.projects = [project('loja'), project('blog'), project('solto')]
  termo.services = [api, site]
  termo.containers = [db]
  termo.environments = [loja]
  termo.sessions = [session(1, 'loja')]
  termo.layout = { version: 1, projectId: 'loja', open: [], panes: { loja: [1] }, split: 0.5 }
})
afterEach(() => {
  store.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
async function start() {
  store = createStore(termo)
  store.start()
  await flush()
  expect(state().phase).toBe('ready')
}

describe('what is known of them', () => {
  it('follows the engine, and forgets how those that are gone were', async () => {
    await start()
    termo.progress('e', 'starting')
    expect(state().environmentProgress).toMatchObject([{ id: 'e', phase: 'starting' }])
    termo.changeEnvironments([])
    expect([state().environments, state().environmentProgress]).toEqual([[], []])
  })

  it('is nothing for an engine from before them, or where they do not work', async () => {
    termo.environments = undefined
    await start()
    expect([state().environments, state().knowsPlaces]).toEqual([null, false])
    store.actions.openEnvironment(null)
    expect(state().dialog).toBeNull()
    store.stop()
    termo.environments = [loja]
    termo.platform = 'win32'
    await start()
    // The services do have a folder and a port there.
    expect([state().environments, state().knowsPlaces]).toEqual([null, true])
  })

  it('closes the dialog of one that is gone', async () => {
    await start()
    store.actions.requestRemoveEnvironment('e')
    expect(state().dialog).toEqual({ type: 'remove-environment', id: 'e' })
    termo.changeEnvironments([])
    expect(state().dialog).toBeNull()
  })
})

describe('a start and a stop', () => {
  it('is asked once, until it shows', async () => {
    await start()
    void store.actions.startEnvironment('e')
    void store.actions.startEnvironment('e')
    void store.actions.stopEnvironment('e')
    expect(state().asked).toEqual({ e: { how: 'start' } })
    store.actions.openEnvironment('e')
    expect(state().dialog).toBeNull()
    await flush()
    expect(state().asked).not.toEqual({})
    termo.progress('e', 'starting')
    await flush()
    expect([termo.called('startEnvironment'), termo.called('stopEnvironment'), state().asked]).toEqual([[['e']], [], {}])
    store.actions.openEnvironment('e')
    expect(state().dialog).toBeNull()
    termo.progress('e', 'idle')
    store.actions.openEnvironment('e')
    expect(state().dialog).toEqual({ type: 'environment', id: 'e' })
  })

  it('stops waiting if nothing had to change', async () => {
    await start()
    void store.actions.stopEnvironment('e')
    await flush()
    await vi.advanceTimersByTimeAsync(2100)
    expect(state().asked).toEqual({})
  })

  it('tells why it was refused, and forgets it with the engine', async () => {
    await start()
    termo.errors.startEnvironment = 'O ambiente não existe mais.'
    await store.actions.startEnvironment('e')
    expect(state().toast?.text).toBe('O ambiente não existe mais.')
    expect(state().asked).toEqual({})
    delete termo.errors.startEnvironment
    void store.actions.startEnvironment('e')
    termo.crash()
    expect(state().asked).toEqual({})
  })

  it('tells of a failure only to who does not see the environment', async () => {
    await start()
    const fail = () => {
      termo.progress('e', 'starting')
      termo.progress('e', 'idle', { db: { state: 'failed', detail: 'x' }, api: { state: 'blocked' } })
    }
    const told = () => state().toast?.text ?? null
    store.actions.openPanel()
    fail()
    store.actions.openMonitor()
    fail()
    expect(told()).toBeNull()
    store.actions.openNow()
    fail()
    expect(told()).toBe('O ambiente Loja não iniciou por completo. Falhou: db.')
    const { id } = state().toast!
    // One that had ended by itself was not to be stopped.
    termo.progress('e', 'stopping')
    termo.progress('e', 'idle', { site: { state: 'failed' } })
    expect(state().toast!.id).toBe(id)
    // What changes later by itself is not of a start.
    termo.progress('e', 'idle', { site: { state: 'failed' } })
    expect(state().toast!.id).toBe(id)
    termo.progress('e', 'stopping')
    termo.progress('e', 'idle', { db: { state: 'failed' } })
    expect(told()).toBe('O ambiente Loja não parou por completo. Falhou: db.')
  })
})

describe('saving one', () => {
  it('says what is wrong before asking, and closes once it is saved', async () => {
    await start()
    store.actions.openEnvironment(null)
    expect(await store.actions.saveEnvironment(null, 'Loja', [])).toBe('Marque pelo menos um serviço ou contêiner.')
    expect(termo.called('setEnvironment')).toEqual([])
    termo.errors.setEnvironment = 'Espere o ambiente terminar de iniciar ou de parar.'
    expect(await store.actions.saveEnvironment('e', 'Loja', loja.items)).toBe(termo.errors.setEnvironment)
    expect(state().dialog).not.toBeNull()
    delete termo.errors.setEnvironment
    expect(await store.actions.saveEnvironment(null, ' Nova ', loja.items)).toBeNull()
    expect(termo.called('setEnvironment').at(-1)).toEqual([{ name: 'Nova', items: loja.items }])
    expect([state().dialog, state().environments!.length]).toEqual([null, 2])
  })
})

describe('the way to one', () => {
  it('is the Painel of the current project if it is in it, or else of another', async () => {
    await start()
    store.actions.showEnvironment('e')
    expect([state().view, state().layout.projectId, state().sought]).toEqual(['project', 'loja', 'e'])
    store.actions.foundEnvironment()
    expect(state().sought).toBeNull()
    store.actions.selectProject('solto')
    store.actions.showEnvironment('e')
    expect(state().layout.projectId).toBe('loja')
  })

  it('is the Monitor, with every area, if it is of no project', async () => {
    termo.projects = projectsIn({ loja: 'a', blog: 'b' })
    termo.environments = [environment('f', [{ ...containerItem('db', 'x'), folder: '/away' }])]
    termo.layout = { ...termo.layout!, area: 'a' }
    await start()
    store.actions.showEnvironment('f')
    expect([state().view, state().layout.area, state().sought]).toEqual(['monitor', null, 'f'])
  })
})

describe('the log of an item', () => {
  it('stays in the Painel that has its environment', async () => {
    await start()
    store.actions.openPanel()
    store.actions.showLog('site')
    expect([state().layout.projectId, loggedService(state())?.id]).toEqual(['loja', 'site'])
    store.actions.openMonitor()
    store.actions.showLog('site')
    expect([state().layout.projectId, loggedService(state())?.id]).toEqual(['blog', 'site'])
    store.actions.showLog(db.id)
    expect([state().layout.projectId, loggedContainer(state())?.id]).toEqual(['blog', db.id])
  })

  it('of a container of no project shows in one that shares its environment', async () => {
    const away = container('db', null, { folder: '/away', files: ['/away/compose.yaml'] })
    termo.containers = [away]
    termo.environments = [environment('e', [serviceItem('site'), { ...containerItem('db', 'x'), folder: '/away', files: [] }])]
    await start()
    store.actions.openMonitor()
    store.actions.showLog(away.id)
    expect([state().view, state().layout.projectId, loggedContainer(state())?.id]).toEqual(['project', 'blog', away.id])
    termo.changeEnvironments([])
    store.actions.openMonitor()
    store.actions.showLog(away.id)
    expect(state().view).toBe('monitor')
  })
})

describe('the folder and the port of a service', () => {
  it('go to an engine that keeps them', async () => {
    await start()
    const add = (folder: string, port: string) => store.actions.addService('loja', 'web', 'x', { folder, port })
    for (const port of ['0', '65536', '3000a', '-1', '1.5']) {
      expect(await add('', port)).toBe('A porta precisa ser um número de 1 a 65535.')
    }
    for (const folder of ['/etc', '~/x', '../x', 'a/../../b', 'C:\\x']) {
      expect(await add(folder, '')).toMatch(/^A pasta precisa ficar dentro do projeto\./)
    }
    expect(termo.called('addService')).toEqual([])
    expect(await add(' web/api ', ' 3000 ')).toBeNull()
    expect(termo.called('addService')).toEqual([
      [{ projectId: 'loja', name: 'web', command: 'x', folder: 'web/api', port: 3000 }]
    ])
    await store.actions.updateService('site', 'site', 'x', { folder: '', port: '' })
    expect(termo.called('updateService')).toEqual([[{ id: 'site', name: 'site', command: 'x', folder: '', port: null }]])
  })

  it('never go to one from before them', async () => {
    termo.environments = undefined
    await start()
    await store.actions.updateService('site', 'site', 'x', { folder: 'a', port: '1' })
    expect(termo.called('updateService')).toEqual([[{ id: 'site', name: 'site', command: 'x' }]])
  })
})

it('asks before deleting a stopped service that is in an environment', async () => {
  await start()
  store.actions.requestRemoveService('site')
  expect(state().dialog).toEqual({ type: 'remove-service', id: 'site' })
  store.actions.dismissDialog()
  termo.changeEnvironments([])
  store.actions.requestRemoveService('site')
  await flush()
  expect(state().dialog).toBeNull()
  expect(termo.called('removeService')).toEqual([['site']])
})
