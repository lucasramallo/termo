// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  detected,
  environment,
  FakeTermo,
  project,
  requestedItem,
  service,
  serviceItem,
  serviceRequest,
  session,
  withAgent
} from '../test-support/fake-termo'
import { createStore, loggedService, showsPanel, type Store } from './store'

let termo: FakeTermo
let store: Store
const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}
const state = () => store.getState()
const toast = () => state().toast?.text
const shown = () => {
  const { dialog } = state()
  return dialog?.type === 'request' ? dialog.request : undefined
}
const ofLoja = serviceRequest('a', 1, [requestedItem('api')])
const ofBlog = serviceRequest('b', 2, [requestedItem('site', { folder: '/work/blog' })])
/** Something to wait for, and what ends the wait. */
const hold = () => {
  let release = () => {}
  termo.held = new Promise<void>((resolve) => (release = resolve))
  return async () => {
    termo.held = undefined
    release()
    await flush()
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  termo = new FakeTermo()
  termo.settings = { codexOwnProcess: true, autoServices: true }
  termo.projects = [project('loja'), project('blog')]
  termo.services = []
  termo.containers = []
  termo.environments = []
  termo.requests = [ofLoja, ofBlog]
  termo.detected = []
  termo.sessions = [session(1, 'loja', { title: 'claude' }), session(2, 'blog', { title: 'outro' }), session(3, 'loja')]
  termo.layout = { version: 1, projectId: 'loja', open: [], panes: { loja: [3] }, split: 0.5 }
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

describe('a request of an agent', () => {
  it('is kept, and never opens by itself', async () => {
    await start()
    expect(state().requests).toEqual([ofLoja, ofBlog])
    const { focusRequest } = state()
    termo.setRequests([ofLoja, ofBlog, serviceRequest('c', 3, [requestedItem('x')])])
    expect(state().requests).toHaveLength(3)
    expect([state().dialog, state().focusRequest, state().view]).toEqual([null, focusRequest, 'project'])
  })

  it('is nothing for an engine from before it', async () => {
    termo.requests = undefined
    termo.detected = undefined
    await start()
    expect([state().requests, state().detected]).toEqual([[], []])
    store.actions.openRequest('a')
    expect(state().dialog).toBeNull()
  })

  it('opens when it is asked for, and stays pending if it is closed', async () => {
    await start()
    store.actions.openRequest('b')
    expect(shown()).toEqual(ofBlog)
    store.actions.dismissDialog()
    expect([state().dialog, state().requests.length, termo.called('answerRequest')]).toEqual([null, 2, []])
    store.actions.openRequest('gone')
    expect(state().dialog).toBeNull()
  })

  it('opens over its session from a notification', async () => {
    await start()
    termo.openSession(2)
    expect(shown()).toEqual(ofBlog)
    expect(state()).toMatchObject({ focusedId: 2, layout: { projectId: 'blog' } })
    termo.openSession(3)
    expect([state().dialog, state().focusedId]).toEqual([null, 3])
  })

  it('does not open for the shortcut that goes to the session that waits', async () => {
    termo.sessions = [session(1, 'loja', withAgent('needs')), session(3, 'loja')]
    await start()
    store.actions.showNextWaiting()
    expect([state().focusedId, state().dialog]).toEqual([1, null])
  })

  it('tells of one that has no agent to call for the person, once, unless it is in front of them', async () => {
    await start()
    const other = serviceRequest('c', 2, [requestedItem('x')], { agent: null })
    termo.setRequests([ofLoja, other])
    expect(toast()).toBe('outro pede para iniciar serviços.')
    store.actions.notify('outra coisa')
    termo.setRequests([ofLoja, { ...other, newProjects: ['/x'] }])
    termo.setRequests([ofLoja, other, serviceRequest('d', 3, [requestedItem('x')], { agent: null })])
    expect(toast()).toBe('outra coisa')
  })
})

describe('the revision of a request', () => {
  const at = (revision: string, change = {}) => ({ ...ofLoja, ...change, revision })

  it('goes with the answer, and is the one that is on screen', async () => {
    termo.requests = [at('one'), ofBlog]
    await start()
    store.actions.openRequest('a')
    const seen = shown()!
    termo.setRequests([at('two', { newProjects: ['/x'] }), ofBlog])
    // A click on what was there before it changed is no answer to what is there now.
    expect(await store.actions.answerRequest(seen, true)).toBeNull()
    expect(termo.called('answerRequest')).toEqual([])
    expect(state().dialog).toMatchObject({ request: { revision: 'two' }, changed: true })
    void store.actions.answerRequest(shown()!, true)
    await flush()
    expect(termo.called('answerRequest')).toEqual([['a', true, 'two']])
  })

  it('makes it another one, even with the same content', async () => {
    termo.requests = [at('one')]
    await start()
    store.actions.openRequest('a')
    termo.setRequests([at('one')])
    expect(state().dialog).toMatchObject({ changed: false })
    termo.setRequests([at('two')])
    expect(state().dialog).toMatchObject({ request: { revision: 'two' }, changed: true })
  })

  it('keeps the dialog open with the reason when the engine knows of a newer one', async () => {
    termo.requests = [at('one')]
    termo.errors.answerRequest = 'Algo mudou desde o pedido.'
    termo.codes.answerRequest = 'request_changed'
    await start()
    store.actions.openRequest('a')
    expect(await store.actions.answerRequest(shown()!, true)).toBe('Algo mudou desde o pedido.')
    expect(state()).toMatchObject({ answering: null, dialog: { type: 'request' } })
  })
})

describe('while a request is open', () => {
  it('shows what it changed to, and counts it as changed only then', async () => {
    await start()
    store.actions.openRequest('a')
    const { dialog } = state()
    // The others may change.
    termo.setRequests([ofLoja])
    expect(state().dialog).toBe(dialog)
    const changed = { ...ofLoja, items: [requestedItem('api', { command: 'make dev' })] }
    termo.setRequests([changed])
    expect(state().dialog).toEqual({ type: 'request', request: changed, changed: true })
  })

  it('closes and says so when it is gone', async () => {
    await start()
    store.actions.openRequest('a')
    termo.setRequests([ofBlog])
    expect(state().dialog).toBeNull()
    expect(toast()).toMatch(/^O pedido de claude não espera mais\./)
  })

  it('does the same when it gives its place to another of its session, which does not open', async () => {
    await start()
    store.actions.openRequest('a')
    termo.setRequests([serviceRequest('c', 1, [requestedItem('api')])])
    expect(state().dialog).toBeNull()
    expect(toast()).toBe('O pedido de claude foi trocado por outro.')
  })

  it('says nothing of the ones that were not open', async () => {
    await start()
    termo.setRequests([])
    expect(state().toast).toBeNull()
  })
})

describe('the answer', () => {
  const open = async (id = 'a') => {
    await start()
    store.actions.openRequest(id)
    return shown()!
  }

  it('is sent once, however many clicks there are', async () => {
    const request = await open()
    const release = hold()
    const answers = [store.actions.answerRequest(request, true), store.actions.answerRequest(request, false)]
    await flush()
    expect(state().answering).toBe('a')
    await release()
    await vi.advanceTimersByTimeAsync(3000)
    expect(await Promise.all(answers)).toEqual([null, null])
    expect(termo.called('answerRequest')).toEqual([['a', true, 'one']])
    expect([state().answering, state().dialog]).toEqual([null, null])
  })

  it('is not sent for what is not what the engine has any more', async () => {
    const request = await open()
    termo.setRequests([{ ...ofLoja, items: [requestedItem('api', { command: 'make dev' })] }])
    expect(await store.actions.answerRequest(request, true)).toBeNull()
    expect(termo.called('answerRequest')).toEqual([])
    expect(shown()!.items[0]!.command).toBe('make dev')
  })

  it('leaves everything as it was after a refusal, and tells of the others that wait', async () => {
    const request = await open()
    const { focusRequest, layout } = state()
    expect(await store.actions.answerRequest(request, false)).toBeNull()
    expect(termo.called('answerRequest')).toEqual([['a', false, 'one']])
    expect(state()).toMatchObject({ dialog: null, layout, focusRequest: focusRequest + 1 })
    expect(toast()).toBe('Outro pedido espera sua resposta.')
  })

  it('takes the person to the environment, which may come after it', async () => {
    termo.requests = [{ ...ofLoja, environment: 'Loja', environmentChange: 'new' }]
    const request = await open()
    const answer = store.actions.answerRequest(request, true)
    await flush()
    termo.changeServices([service('api', 'loja')])
    termo.changeEnvironments([environment('e', [serviceItem('api')], 'Loja')])
    expect(await answer).toBeNull()
    expect([state().sought, showsPanel(state()), state().dialog]).toEqual(['e', true, null])
  })

  it('takes the person to the first service without an environment', async () => {
    const request = await open('b')
    termo.changeServices([service('site', 'blog', { folder: '' })])
    await store.actions.answerRequest(request, true)
    expect(state().layout.projectId).toBe('blog')
    expect(loggedService(state())?.id).toBe('site')
  })

  it('goes nowhere if nothing of it shows, or if the person closed it meanwhile', async () => {
    const request = await open()
    const answer = store.actions.answerRequest(request, true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(await answer).toBeNull()
    expect(showsPanel(state())).toBe(false)

    termo.setRequests([ofBlog])
    termo.changeServices([service('site', 'blog', { folder: '' })])
    store.actions.openRequest('b')
    const release = hold()
    const other = store.actions.answerRequest(shown()!, true)
    store.actions.dismissDialog()
    await release()
    await other
    expect([state().layout.projectId, showsPanel(state())]).toEqual(['loja', false])
  })

  it('stays open with the reason, and can be given again', async () => {
    const request = await open()
    termo.errors.answerRequest = 'Não foi possível salvar.'
    termo.codes.answerRequest = 'internal'
    expect(await store.actions.answerRequest(request, true)).toBe('Não foi possível salvar.')
    expect([shown(), state().answering, state().toast]).toEqual([ofLoja, null, null])
    delete termo.errors.answerRequest
    await store.actions.answerRequest(request, false)
    expect(state().dialog).toBeNull()
  })

  it('shows what changed, and why it was not taken', async () => {
    const request = await open()
    termo.errors.answerRequest = 'Algo mudou desde o pedido.'
    termo.codes.answerRequest = 'request_changed'
    const release = hold()
    const answer = store.actions.answerRequest(request, true)
    const changed = { ...ofLoja, items: [requestedItem('api', { command: 'make dev' })] }
    termo.setRequests([changed])
    await release()
    expect(await answer).toBe('Algo mudou desde o pedido.')
    expect(state().dialog).toMatchObject({ request: changed, changed: true })
  })

  it('keeps the dialog while the engine works on it, though it is out of the list', async () => {
    const request = await open()
    const release = hold()
    const answer = store.actions.answerRequest(request, false)
    termo.setRequests([ofBlog])
    expect(shown()).toEqual(ofLoja)
    await release()
    await answer
    expect(state().dialog).toBeNull()
  })

  it('closes if nobody waits for it any more', async () => {
    const request = await open()
    termo.errors.answerRequest = 'O pedido não existe mais.'
    termo.codes.answerRequest = 'not_found'
    expect(await store.actions.answerRequest(request, true)).toBeNull()
    expect([state().dialog, toast()]).toEqual([null, 'O pedido não existe mais.'])
  })

  it('tells what went wrong to who closed it, and is forgotten with the engine', async () => {
    const request = await open()
    termo.errors.answerRequest = 'Não foi possível salvar.'
    let release = hold()
    let answer = store.actions.answerRequest(request, true)
    store.actions.dismissDialog()
    await release()
    await answer
    expect(toast()).toBe('Não foi possível salvar.')

    store.actions.openRequest('a')
    release = hold()
    answer = store.actions.answerRequest(shown()!, true)
    termo.crash()
    expect(state()).toMatchObject({ answering: null, dialog: null, requests: [], detected: [] })
    await release()
    await answer
    expect(state().answering).toBeNull()
  })
})

describe('a server that an agent left', () => {
  const web = detected('web', 'loja', { folder: '/work/loja/front', ports: [5173] })
  const typed = { name: 'web', command: 'npm run dev', folder: 'front', port: '5173' }
  const adopted = { id: 'web', name: 'web', command: 'npm run dev', folder: '/work/loja/front', port: 5173 }
  beforeEach(() => {
    termo.requests = []
    termo.detected = [web]
  })

  it('is stopped once, until it is known to be', async () => {
    await start()
    const release = hold()
    const stops = [store.actions.stopDetected('web'), store.actions.stopDetected('web')]
    expect(termo.called('stopDetected')).toEqual([['web']])
    expect(state().ending).toEqual(['web'])
    await release()
    await Promise.all(stops)
    expect([state().ending, state().detected]).toEqual([[], []])
  })

  it('says that it did not end, and can be tried again', async () => {
    await start()
    termo.errors.stopDetected = 'O programa não encerrou.'
    await store.actions.stopDetected('web')
    expect([toast(), state().ending]).toEqual(['web: O programa não encerrou.', []])
  })

  it('becomes a service, and the person goes to its log', async () => {
    await start()
    store.actions.openAdoption('web')
    expect(state().dialog).toMatchObject({ type: 'adopt', server: web })
    expect(await store.actions.adoptDetected(web, typed)).toEqual({ problem: null, over: false })
    expect(termo.called('adoptDetected')).toEqual([[adopted]])
    expect(state().dialog).toBeNull()
    expect([showsPanel(state()), loggedService(state())?.name]).toEqual([true, 'web'])
  })

  it('goes to the root of its project without a folder', async () => {
    await start()
    store.actions.openAdoption('web')
    await store.actions.adoptDetected(web, { ...typed, folder: ' ', port: '' })
    expect(termo.called('adoptDetected')).toEqual([[{ ...adopted, folder: '/work/loja', port: null }]])
  })

  it('is not touched if something is wrong with what was typed', async () => {
    await start()
    store.actions.openAdoption('web')
    const problem = async (change: Partial<typeof typed>) =>
      (await store.actions.adoptDetected(web, { ...typed, ...change })).problem
    expect(await problem({ command: ' ' })).toBe('Digite o comando do serviço.')
    expect(await problem({ port: 'x' })).toBe('A porta precisa ser um número de 1 a 65535.')
    expect(await problem({ folder: '../x' })).toMatch(/^A pasta precisa ficar dentro do projeto\./)
    expect(termo.called('adoptDetected')).toEqual([])
  })

  it('stays open while it is stopped, and with why there is no service', async () => {
    await start()
    store.actions.openAdoption('web')
    termo.errors.adoptDetected = 'O programa foi parado, mas a porta 5173 continua em uso.'
    termo.codes.adoptDetected = 'port_in_use'
    const release = hold()
    const answer = store.actions.adoptDetected(web, typed)
    termo.setDetected([{ ...web, stopping: true }])
    expect(state().dialog).toMatchObject({ type: 'adopt' })
    await release()
    expect(await answer).toEqual({ problem: termo.errors.adoptDetected, over: true })
    expect([state().detected, state().dialog?.type]).toEqual([[], 'adopt'])
    // Not even after more news.
    termo.setDetected([])
    expect(state().dialog?.type).toBe('adopt')
  })

  it('can be tried again if it did not end', async () => {
    await start()
    store.actions.openAdoption('web')
    termo.errors.adoptDetected = 'O programa não encerrou.'
    termo.codes.adoptDetected = 'stop_failed'
    expect(await store.actions.adoptDetected(web, typed)).toEqual({ problem: 'O programa não encerrou.', over: false })
    termo.setDetected([])
    expect([state().dialog, toast()]).toEqual([null, 'web não está mais rodando.'])
  })

  it('tells who closed the dialog what came of it, and leaves them where they are', async () => {
    await start()
    store.actions.openAdoption('web')
    let release = hold()
    let answer = store.actions.adoptDetected(web, typed)
    store.actions.dismissDialog()
    // One thing at a time, also from another opening.
    store.actions.openAdoption('web')
    expect(state().dialog).toBeNull()
    await release()
    await answer
    expect([toast(), showsPanel(state())]).toEqual(['web agora é um serviço.', false])

    termo.setDetected([web])
    termo.errors.adoptDetected = 'O programa não encerrou.'
    store.actions.openAdoption('web')
    release = hold()
    answer = store.actions.adoptDetected(web, typed)
    store.actions.dismissDialog()
    await release()
    await answer
    expect(toast()).toBe('web: O programa não encerrou.')
  })

  it('closes its dialog when the service is there and did not start, which it says', async () => {
    await start()
    termo.errors.adoptDetected = 'O serviço foi registrado, mas não iniciou: disco cheio'
    termo.codes.adoptDetected = 'registered_not_started'
    store.actions.openAdoption('web')
    const answer = store.actions.adoptDetected(web, typed)
    termo.changeServices([...termo.services!, service('new', 'loja', { name: 'web' })])
    expect(await answer).toEqual({ problem: null, over: false })
    expect([state().dialog, toast()]).toEqual([null, `web: ${termo.errors.adoptDetected}`])
    // Where it can be started again.
    expect([showsPanel(state()), state().focusRequest]).not.toEqual([false, 0])
    expect(loggedService(state())?.id).toBe('new')
  })

  it('closes its dialog, and says so, if it ends by itself', async () => {
    await start()
    store.actions.openAdoption('web')
    termo.setDetected([{ ...web, ports: [1] }])
    expect(state().dialog?.type).toBe('adopt')
    termo.setDetected([])
    expect([state().dialog, toast()]).toEqual([null, 'web não está mais rodando.'])
  })
})
