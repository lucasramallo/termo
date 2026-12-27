// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Layout } from '../../../shared/api'
import { FakeTermo, project, session } from '../test-support/fake-termo'
import { createStore, currentPanes, currentProject, focusedPane, type Store } from './store'

const layout = (change: Partial<Layout> = {}): Layout => ({
  version: 1,
  projectId: 'a',
  open: ['a'],
  panes: { a: [1, 2, 3] },
  split: 0.56,
  ...change
})

describe('store', () => {
  let termo: FakeTermo
  let store: Store
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const start = () => {
    store.start()
    return settle()
  }
  let actions: Store['actions']
  const getState = () => store.getState()
  const panes = () => currentPanes(getState())

  beforeEach(() => {
    vi.useFakeTimers()
    termo = new FakeTermo()
    termo.projects = [project('a'), project('b')]
    termo.sessions = [session(1, 'a'), session(2, 'a'), session(3, 'a'), session(4, 'b')]
    termo.layout = layout()
    store = createStore(termo)
    actions = store.actions
  })

  afterEach(() => {
    store.stop()
    vi.useRealTimers()
  })

  describe('loading', () => {
    it('loads the state once and prunes the layout against it', async () => {
      termo.layout = layout({ projectId: 'gone', open: ['gone', 'b'], panes: { a: [2, 99], gone: [1] } })
      await start()
      expect(getState()).toMatchObject({ phase: 'ready', layout: { projectId: 'a', open: ['b'], panes: { a: [2] } } })
      expect(termo.called('state')).toHaveLength(1)
    })

    it('applies on top of the snapshot the events that arrive before it', async () => {
      const reply = Promise.withResolvers<Awaited<ReturnType<FakeTermo['state']>>>()
      const snapshot = await termo.state()
      termo.state = () => reply.promise
      store.start()
      await settle()
      termo.update(1, { title: 'nova' })
      termo.emit({ event: 'session.closed', data: { id: 2 } })
      expect(getState().phase).toBe('connecting')
      reply.resolve(snapshot)
      await settle()
      expect(getState().sessions.map(({ id, title }) => [id, title])).toEqual([
        [1, 'nova'],
        [3, 'sessão 3'],
        [4, 'sessão 4']
      ])
      expect(panes()).toEqual([1, 3])
    })

    it('takes the same event twice', async () => {
      await start()
      const added = session(9, 'a')
      termo.emit({ event: 'session.created', data: added })
      termo.emit({ event: 'session.created', data: added })
      termo.emit({ event: 'project.added', data: project('b') })
      expect(getState().sessions.filter(({ id }) => id === 9)).toHaveLength(1)
      expect(getState().projects).toHaveLength(2)
    })

    it('tells a failed first connection from a loss, and retries it', async () => {
      termo.status = 'connecting'
      termo.errors.state = 'Não foi possível iniciar o motor.'
      await start()
      expect(getState()).toMatchObject({ phase: 'failed', failure: 'Não foi possível iniciar o motor.' })

      termo.errors.restartDaemon = 'Ainda não.'
      await actions.restart()
      expect(getState()).toMatchObject({ phase: 'failed', failure: 'Ainda não.', restarting: false })

      delete termo.errors.state
      delete termo.errors.restartDaemon
      await actions.restart()
      expect(getState().phase).toBe('ready')
      expect(panes()).toEqual([1, 2, 3])
    })
  })

  describe('losing the engine', () => {
    it('drops sessions and panes, keeps the projects and loads again after a restart', async () => {
      await start()
      actions.openNewSession()
      termo.crash()
      expect(getState()).toMatchObject({ phase: 'lost', sessions: [], layout: { panes: {} }, dialog: null })
      expect(getState().projects).toHaveLength(2)

      // The ids of the new engine start again: 1 is another session now.
      termo.sessions = [session(1, 'a')]
      await actions.restart()
      expect(getState().phase).toBe('ready')
      expect(getState().sessions).toHaveLength(1)
      expect(panes()).toEqual([])
    })

    it('stays lost and says why if the restart fails', async () => {
      await start()
      termo.crash()
      termo.errors.restartDaemon = 'Não deu.'
      await actions.restart()
      expect(getState()).toMatchObject({ phase: 'lost', restarting: false, toast: { text: 'Não deu.' } })
    })

    it('ignores the snapshot of an engine lost meanwhile', async () => {
      store.start()
      termo.setStatus('lost')
      await settle()
      expect(getState()).toMatchObject({ phase: 'lost', sessions: [] })
    })

    it('drops the saved panes when the page opens with the engine already lost', async () => {
      termo.status = 'lost'
      termo.errors.state = 'A conexão caiu.'
      await start()
      delete termo.errors.state
      await actions.restart()
      expect(getState().phase).toBe('ready')
      expect(panes()).toEqual([])
      expect(getState().layout.open).toEqual(['a'])
    })
  })

  describe('layout', () => {
    it('saves changes together, and nothing before loading', async () => {
      store.start()
      actions.setSplit(0.3)
      window.dispatchEvent(new Event('pagehide'))
      expect(termo.saved).toEqual([])
      await settle()
      await vi.runAllTimersAsync()
      expect(termo.saved).toEqual([])
      actions.setSplit(0.4)
      actions.setSplit(0.5)
      await vi.runAllTimersAsync()
      expect(termo.saved).toEqual([layout({ split: 0.5 })])
    })

    it('saves at once when the page hides', async () => {
      await start()
      actions.setSplit(0.4)
      window.dispatchEvent(new Event('pagehide'))
      expect(termo.saved).toHaveLength(1)
      await vi.runAllTimersAsync()
      expect(termo.saved).toHaveLength(1)
    })

    it('saves the pruned layout', async () => {
      termo.layout = layout({ panes: { a: [99] } })
      await start()
      await vi.runAllTimersAsync()
      expect(termo.saved).toEqual([layout({ panes: {} })])
    })
  })

  describe('panes', () => {
    beforeEach(start)

    it('focuses by position, ignoring the ones that are not there', () => {
      actions.focusPaneAt(3)
      expect(focusedPane(getState())).toBe(3)
      actions.focusPaneAt(4)
      expect(focusedPane(getState())).toBe(3)
    })

    it('hides the focused one without closing it, and focuses its neighbour', () => {
      actions.focusPaneAt(2)
      actions.hideFocusedPane()
      expect(panes()).toEqual([1, 3])
      expect(focusedPane(getState())).toBe(3)
      expect(termo.called('closeSession')).toEqual([])
    })

    it('focuses on one only if there are more, and goes back when that one leaves', () => {
      actions.toggleMaximized(2)
      expect(getState()).toMatchObject({ maximized: true, focusedId: 2 })
      termo.emit({ event: 'session.closed', data: { id: 2 } })
      expect(getState().maximized).toBe(false)
      actions.hidePane(3)
      actions.toggleMaximized()
      expect(getState().maximized).toBe(false)
    })

    it('stays on the one in focus when another leaves', () => {
      actions.toggleMaximized(2)
      termo.emit({ event: 'session.closed', data: { id: 1 } })
      expect(getState()).toMatchObject({ maximized: true, focusedId: 2 })
    })

    it('shows a session of another project there', () => {
      actions.showSession(4)
      expect(currentProject(getState())?.id).toBe('b')
      expect(getState().layout).toMatchObject({ open: ['a', 'b'], panes: { a: [1, 2, 3], b: [4] } })
      expect(focusedPane(getState())).toBe(4)
    })
  })

  it('goes to another project when the current one is removed', async () => {
    await start()
    termo.emit({ event: 'project.removed', data: { id: 'a' } })
    expect(currentProject(getState())?.id).toBe('b')
    expect(getState().sessions.map(({ id }) => id)).toEqual([4])
  })

  it('takes a toast away after a while', async () => {
    await start()
    termo.errors.createSession = 'A pasta do projeto não existe mais.'
    await actions.createSession('a', 'shell')
    expect(getState().toast?.text).toBe('A pasta do projeto não existe mais.')
    await vi.runAllTimersAsync()
    expect(getState().toast).toBeNull()
  })
})
