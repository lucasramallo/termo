// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../../../shared/api'
import { FakeTermo, project, service, serviceSession, session, withAgent } from '../test-support/fake-termo'
import { createStore, currentPanes, loggedService, loggedSession, showsPanel, type Store } from './store'

let termo: FakeTermo
let store: Store
const api = service('api', 'p')
const web = service('web', 'p')
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}
const state = () => store.getState()
const ids = () => state().sessions.map(({ id }) => id)

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  termo = new FakeTermo()
  termo.projects = [project('p'), project('q')]
  termo.services = [api, web]
  termo.sessions = [session(1, 'p'), serviceSession(2, api)]
  termo.layout = { version: 1, projectId: 'p', open: ['p'], panes: { p: [1, 2] }, split: 0.5 }
})
afterEach(() => {
  store.stop()
  vi.restoreAllMocks()
})

async function start() {
  store = createStore(termo)
  store.start()
  await flush()
  expect(state().phase).toBe('ready')
}
/** Requests from then on wait. */
function hold(): () => Promise<void> {
  let release = () => {}
  termo.held = new Promise((resolve) => (release = resolve))
  return async () => {
    termo.held = undefined
    release()
    await flush()
  }
}

describe('the Painel', () => {
  it('is of each project, and not there with an engine that has no services', async () => {
    await start()
    store.actions.togglePanel()
    expect(showsPanel(state())).toBe(true)
    store.actions.selectProject('q')
    expect(showsPanel(state())).toBe(false)
    store.actions.selectProject('p')
    expect(showsPanel(state())).toBe(true)
    store.actions.togglePanel()
    expect(showsPanel(state())).toBe(false)
    store.stop()

    termo.services = undefined
    await start()
    store.actions.togglePanel()
    expect([state().services, showsPanel(state())]).toEqual([null, false])
  })

  it('gives way to a session that is shown, and does nothing in Agora', async () => {
    await start()
    store.actions.openPanel()
    store.actions.showSession(1)
    expect(showsPanel(state())).toBe(false)
    store.actions.openNow()
    store.actions.togglePanel()
    expect([state().view, showsPanel(state())]).toEqual(['now', false])
  })

  it('shows the log of the first service, or of the one chosen', async () => {
    await start()
    expect(loggedSession(state())).toBeNull()
    store.actions.openPanel()
    expect([loggedService(state())?.id, loggedSession(state())]).toEqual(['api', 2])
    store.actions.showLog('web')
    expect([loggedService(state())?.id, loggedSession(state())]).toEqual(['web', null])
    await store.actions.removeService('web')
    expect(loggedService(state())?.id).toBe('api')
  })

  it('does not take the news of an agent behind it as seen', async () => {
    termo.sessions[0] = session(1, 'p', { kind: 'claude', ...withAgent('working') })
    await start()
    store.actions.focusPane(1)
    store.actions.openPanel()
    termo.calls.length = 0
    termo.update(1, { ...withAgent('needs'), unread: true })
    expect(termo.called('seen')).toEqual([])
    store.actions.openTerminals()
    expect(termo.called('seen')).toEqual([[1]])
  })
})

describe('starting', () => {
  it('puts the new session where the one that ended was, with its size, and never without it', async () => {
    termo.sessions[1] = serviceSession(2, api, { status: 'exited', stopped: true, cols: 132, rows: 40 })
    await start()
    store.actions.focusPane(2)
    const seen: number[][] = []
    const unsubscribe = store.subscribe(() => seen.push(currentPanes(state())))
    await store.actions.startService('api')
    unsubscribe()
    expect(termo.called('startService')).toEqual([[{ id: 'api', cols: 132, rows: 40 }]])
    expect(ids()).toEqual([1, 3])
    expect([currentPanes(state()), state().focusedId]).toEqual([[1, 3], 3])
    expect(seen.every((panes) => panes.length === 2)).toBe(true)
    // For its terminal to answer what the program asked before it was there.
    expect([store.claimUnseen(3), store.claimUnseen(3)]).toEqual([true, false])
  })

  it('asks only once while there is no answer', async () => {
    await start()
    const release = hold()
    void store.actions.restartService('api')
    void store.actions.restartService('api')
    void store.actions.startService('api')
    expect(state().starting).toEqual(['api'])
    await release()
    expect(state().starting).toEqual([])
    expect([termo.called('restartService').length, termo.called('startService').length]).toEqual([1, 0])
    expect(currentPanes(state())).toEqual([1, 3])
  })

  it('takes the answer that comes before the events', async () => {
    termo.sessions[1] = serviceSession(2, api, { status: 'exited', stopped: true })
    await start()
    const created = serviceSession(3, api)
    termo.startService = async () => ({ ok: true, value: created })
    void store.actions.startService('api')
    termo.emit({ event: 'session.closed', data: { id: 2 } })
    await flush()
    expect([state().starting, currentPanes(state())]).toEqual([['api'], [1, 2]])
    termo.emit({ event: 'session.created', data: created })
    await flush()
    expect([state().starting, currentPanes(state()), ids()]).toEqual([[], [1, 3], [1, 3]])
  })

  it('does not wait for a session that already ended', async () => {
    await start()
    const created = serviceSession(3, web)
    termo.startService = async () => {
      termo.emit({ event: 'session.created', data: created })
      termo.emit({ event: 'session.closed', data: { id: 3 } })
      return { ok: true, value: created }
    }
    await store.actions.startService('web')
    expect([state().starting, ids()]).toEqual([[], [1, 2]])
  })

  it('says nothing about a start that a stop came before, and says the rest', async () => {
    await start()
    termo.errors.startService = 'cancelado'
    termo.codes.startService = 'service_stopped'
    await store.actions.startService('web')
    expect(state().alerts).toEqual([])
    termo.codes.startService = 'spawn_failed'
    await store.actions.startService('web')
    expect(JSON.stringify(state())).toContain('cancelado')
  })

  it('lets go of the ended session if none came in its place', async () => {
    termo.sessions[1] = serviceSession(2, api, { status: 'exited', stopped: true })
    await start()
    termo.errors.startService = 'não deu'
    const release = hold()
    void store.actions.startService('api')
    termo.emit({ event: 'session.closed', data: { id: 2 } })
    expect(ids()).toEqual([1, 2])
    await release()
    expect(ids()).toEqual([1])
  })

  it('drops a session that was closed here by the person', async () => {
    termo.sessions[1] = serviceSession(2, api, { status: 'exited', stopped: true })
    await start()
    store.actions.requestCloseSession(2)
    await flush()
    expect([ids(), currentPanes(state())]).toEqual([[1], [1]])
  })
})

describe('creating', () => {
  it('starts it in a pane, or stays in the Painel with its log', async () => {
    await start()
    expect(await store.actions.addService('p', ' dev ', ' npm run dev ')).toBeNull()
    expect(termo.called('addService')).toEqual([[{ projectId: 'p', name: 'dev', command: 'npm run dev' }]])
    expect([state().focusedId, state().creating]).toEqual([3, 0])

    store.actions.openPanel()
    await store.actions.addService('p', 'outro', 'x')
    expect([showsPanel(state()), loggedService(state())?.name]).toEqual([true, 'outro'])
    expect(currentPanes(state())).not.toContain(loggedSession(state()))
  })

  it('leaves the dialog open with what is wrong', async () => {
    await start()
    store.actions.openNewService('p')
    expect(await store.actions.addService('p', 'x', '')).toContain('comando')
    termo.errors.addService = 'Já existe.'
    expect(await store.actions.addService('p', 'x', 'y')).toBe('Já existe.')
    expect(state().dialog?.type).toBe('new-session')
    expect(termo.called('startService')).toEqual([])
  })
})

describe('removing', () => {
  it('asks and waits for the end of one that runs', async () => {
    await start()
    store.actions.requestRemoveService('api')
    expect(state().dialog).toEqual({ type: 'remove-service', id: 'api' })
    void store.actions.removeService('api')
    void store.actions.removeService('api')
    await flush()
    expect([state().dialog, termo.called('stopService'), termo.called('removeService')]).toEqual([null, [['api']], []])
    termo.end('api', true)
    await flush()
    expect(termo.called('removeService')).toEqual([['api']])
    expect(state().services).toEqual([web])
    expect(ids()).toEqual([1])
  })

  it('does not ask for one that is stopped', async () => {
    await start()
    store.actions.requestRemoveService('web')
    await flush()
    expect([state().dialog, state().services]).toEqual([null, [api]])
  })

  it('gives up when the engine is gone', async () => {
    await start()
    void store.actions.removeService('api')
    await flush()
    termo.crash()
    await flush()
    expect(termo.called('removeService')).toEqual([])
  })

  it('closes the dialog of a service that is gone', async () => {
    await start()
    store.actions.openService('web')
    expect(state().dialog?.type).toBe('edit-service')
    termo.emit({ event: 'services.updated', data: { services: [api] } })
    expect(state().dialog).toBeNull()
  })
})

it('edits the service instead of giving its session a name', async () => {
  await start()
  store.actions.focusPane(2)
  store.actions.renameFocusedSession()
  expect(state().dialog).toEqual({ type: 'edit-service', id: 'api' })
  expect(await store.actions.updateService('api', 'servidor', 'npm start')).toBeNull()
  expect(state().dialog).toBeNull()
  expect(state().sessions.map(({ title }: Session) => title)).toEqual(['sessão 1', 'servidor'])
})

it('asks before it takes away a project that has services, though none runs', async () => {
  termo.services = [service('site', 'q')]
  await start()
  store.actions.requestRemoveProject('q')
  expect(state().dialog?.type).toBe('remove-project')
  expect(termo.called('removeProject')).toEqual([])
})
