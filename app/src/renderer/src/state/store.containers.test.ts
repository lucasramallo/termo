// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { container, FakeTermo, project, service, session } from '../test-support/fake-termo'
import { createStore, loggedContainer, loggedService, loggedSession, type Store } from './store'

let termo: FakeTermo
let store: Store
const db = container('db', 'p')
const cache = container('cache', 'q')
const api = service('api', 'p')
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}
const state = () => store.getState()
const stopped = { state: 'exited', exitCode: 0 } as const

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  termo = new FakeTermo()
  termo.settings = { codexOwnProcess: true, autoServices: true }
  termo.projects = [project('p'), project('q')]
  termo.services = [api]
  termo.containers = [db, cache]
  termo.sessions = [session(1, 'p')]
  termo.layout = { version: 1, projectId: 'p', open: ['p'], panes: { p: [1] }, split: 0.5 }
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
function hold(): () => Promise<void> {
  let release = () => {}
  termo.held = new Promise((resolve) => (release = resolve))
  return async () => {
    termo.held = undefined
    release()
    await flush()
  }
}

it('knows the containers of the engine, also while it loads, and none of one without them', async () => {
  store = createStore(termo)
  store.start()
  termo.setContainers([db])
  await flush()
  expect(state().containers).toEqual([db])
  termo.setContainers([])
  expect(state().containers).toEqual([])
  store.stop()
  termo.containers = undefined
  await start()
  expect(state().containers).toEqual([])
})

describe('the log', () => {
  it('is of the first service, or of the one chosen, in the project that it is of', async () => {
    await start()
    store.actions.openPanel()
    expect([loggedService(state())?.id, loggedContainer(state())]).toEqual(['api', undefined])
    store.actions.showLog(db.id)
    await flush()
    expect([loggedService(state()), loggedContainer(state())?.id, loggedSession(state())]).toEqual([undefined, db.id, null])
    expect(termo.called('openContainerLogs')).toEqual([[{ id: db.id, cols: 80, rows: 24 }]])
    expect(state().containerLog).toMatchObject({ id: db.id, session: { id: 101, kind: 'logs' } })
    store.actions.showLog(cache.id)
    expect([state().layout.projectId, loggedContainer(state())?.id]).toEqual(['q', cache.id])
    // Without a service, it is the first container.
    store.actions.selectProject('p')
    termo.setContainers([db, cache, container('zoo', 'q')])
    await store.actions.removeService('api')
    expect(loggedContainer(state())?.id).toBe(db.id)
  })

  it('comes back with the container, as when Docker does', async () => {
    await start()
    store.actions.showLog(db.id)
    await flush()
    termo.setContainers([])
    expect([loggedService(state())?.id, state().containerLog]).toEqual(['api', null])
    termo.setContainers([db])
    await flush()
    expect(state().containerLog?.session?.id).toBe(102)
  })

  it('is never one of the sessions', async () => {
    await start()
    store.actions.showLog(db.id)
    await flush()
    termo.endLog(101)
    expect(state().containerLog?.session?.status).toBe('exited')
    termo.closeLog(101)
    expect(state().sessions.map(({ id }) => id)).toEqual([1])
  })

  it('is asked for only with the Painel on screen, and ends with it', async () => {
    await start()
    expect(termo.called('openContainerLogs')).toEqual([])
    store.actions.showLog(db.id)
    await flush()
    store.actions.openNow()
    expect(state().containerLog?.session?.id).toBe(101)
    store.actions.openTerminals()
    expect(state().containerLog).toBeNull()
    const release = hold()
    store.actions.openPanel()
    store.actions.openTerminals()
    await release()
    expect(termo.called('closeSession')).toEqual([[102]])
  })

  it('is another one with another engine', async () => {
    await start()
    store.actions.showLog(db.id)
    await flush()
    termo.crash()
    expect(state().containerLog).toBeNull()
    await store.actions.restart()
    await flush()
    expect(state().containerLog?.session?.id).toBe(102)
    expect(termo.called('closeSession')).toEqual([])
  })
})

describe('what is done to one', () => {
  it('shows until it is known to be done, once at a time', async () => {
    await start()
    const release = hold()
    void store.actions.stopContainer(db.id)
    void store.actions.stopContainer(db.id)
    void store.actions.restartContainer(db.id)
    expect(state().acting).toEqual({ [db.id]: { verb: 'stop' } })
    // The answer comes first.
    await release()
    expect(state().acting).toEqual({ [db.id]: { verb: 'stop' } })
    termo.changeContainer(db.id, stopped)
    await flush()
    expect(state().acting).toEqual({})
    expect([termo.called('stopContainer'), termo.called('restartContainer')]).toEqual([[[db.id]], []])
  })

  it('may have no news, as when it ends at once', async () => {
    termo.containers = [{ ...db, ...stopped }]
    await start()
    vi.useFakeTimers()
    void store.actions.startContainer(db.id)
    await vi.advanceTimersByTimeAsync(1500)
    expect(state().acting).toEqual({ [db.id]: { verb: 'start' } })
    await vi.advanceTimersByTimeAsync(600)
    expect(state().acting).toEqual({})
  })

  it('is over if the container is gone', async () => {
    await start()
    const release = hold()
    void store.actions.stopContainer(db.id)
    termo.setContainers([])
    await release()
    expect(state().acting).toEqual({})
  })

  it('tells why Docker refused', async () => {
    termo.containers = [{ ...db, ...stopped }]
    termo.errors.startContainer = 'Bind for 0.0.0.0:5432 failed: port is already allocated'
    await start()
    await store.actions.startContainer(db.id)
    expect([state().acting, state().toast?.text]).toEqual([{}, termo.errors.startContainer])
  })

  it('is forgotten with the engine, whose loss already has a message', async () => {
    termo.errors.stopContainer = 'A conexão caiu.'
    await start()
    const release = hold()
    void store.actions.stopContainer(db.id)
    termo.crash()
    await release()
    expect([state().acting, state().toast]).toEqual([{}, null])
  })
})

describe('the automatic services', () => {
  it('are turned on without changing the rest', async () => {
    termo.settings = { codexOwnProcess: false, autoServices: false }
    await start()
    await store.actions.setAutoServices(true)
    expect(termo.called('setSettings')).toEqual([[{ codexOwnProcess: false, autoServices: true }]])
    await store.actions.setCodexOwnProcess(true)
    expect(state().settings).toEqual({ codexOwnProcess: true, autoServices: true })
  })

  it('are not asked to an engine that does not know them', async () => {
    termo.settings = { codexOwnProcess: true }
    await start()
    await store.actions.setAutoServices(true)
    expect(termo.called('setSettings')).toEqual([])
    await store.actions.setCodexOwnProcess(false)
    expect(termo.called('setSettings')).toEqual([[{ codexOwnProcess: false }]])
  })
})
