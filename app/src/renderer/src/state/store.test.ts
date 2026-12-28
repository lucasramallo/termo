// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Layout } from '../../../shared/api'
import { FakeTermo, project, session, withAgent } from '../test-support/fake-termo'
import { createStore, currentPanes, currentProject, focusedPane, type Store, viewedSession } from './store'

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
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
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
    vi.restoreAllMocks()
  })

  describe('alerts', () => {
    const call = (id: number, status: 'needs' | 'done' | 'failed') => {
      termo.update(id, { ...withAgent(status), unread: true })
      termo.emit({ event: 'session.attention', data: { id, status } })
    }
    const alerts = () => getState().alerts.map(({ id, status }) => [id, status])

    it('tells of the sessions that are not in front of the person, one time each', async () => {
      await start()
      call(1, 'done')
      expect(alerts()).toEqual([])
      call(2, 'needs')
      call(4, 'failed')
      call(2, 'done')
      expect(alerts()).toEqual([
        [4, 'failed'],
        [2, 'done']
      ])
    })

    it('takes them away once seen, answered, closed or dismissed', async () => {
      await start()
      call(2, 'needs')
      call(3, 'needs')
      call(4, 'needs')
      actions.showSession(2)
      expect(alerts()).toEqual([
        [3, 'needs'],
        [4, 'needs']
      ])
      termo.update(3, withAgent('working'))
      expect(alerts()).toEqual([[4, 'needs']])
      actions.dismissAlert(getState().alerts[0]!.key)
      expect(alerts()).toEqual([])
      call(4, 'done')
      termo.emit({ event: 'session.closed', data: { id: 4 } })
      expect(alerts()).toEqual([])
    })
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

  describe('updating', () => {
    it('keeps everything on screen while another engine takes the place of this one', async () => {
      await start()
      actions.showSession(2)
      const { layout } = getState()
      termo.setStatus('updating')
      expect(getState()).toMatchObject({ phase: 'ready', updating: true, layout, focusedId: 2 })
      expect(getState().sessions).toHaveLength(4)
      termo.update(1, { title: 'nova' })
      termo.setStatus('connected')
      await settle()
      expect(getState()).toMatchObject({ phase: 'ready', updating: false, layout, focusedId: 2 })
      expect(getState().sessions[0]!.title).toBe('nova')
      expect(termo.called('state')).toHaveLength(1)
    })

    it('becomes a loss if the engine does not come back', async () => {
      await start()
      termo.setStatus('updating')
      termo.crash()
      expect(getState()).toMatchObject({ phase: 'lost', updating: false, sessions: [], layout: { panes: {} } })
    })

    it('loads the engine that came after the sessions ended', async () => {
      await start()
      termo.setStatus('updating')
      termo.sessions = []
      termo.setStatus('connecting')
      expect(getState()).toMatchObject({ phase: 'connecting', sessions: [], layout: { panes: {} } })
      termo.sessions = [session(1, 'b')]
      termo.setStatus('connected')
      await settle()
      expect(getState()).toMatchObject({ phase: 'ready', updating: false, layout: { panes: {} } })
      expect(getState().sessions).toHaveLength(1)
    })

    it('asks once, however many clicks, and says why it failed if the notice does not', async () => {
      await start()
      termo.errors.updateApp = 'Não deu.'
      termo.setUpdate(true, 'Não deu.')
      await Promise.all([actions.update(), actions.update()])
      expect(termo.called('updateApp')).toEqual([[false]])
      expect(getState()).toMatchObject({ updating: false, toast: null })
      termo.setUpdate(false)
      await actions.update()
      expect(getState().toast?.text).toBe('Não deu.')
    })

    it('does not take the place of a dialog opened meanwhile', async () => {
      await start()
      termo.errors.updateApp = 'x'
      termo.codes.updateApp = 'sessions_running'
      const asked = actions.update()
      actions.openSearch()
      await asked
      expect(getState().dialog).toEqual({ type: 'search' })
      actions.dismissDialog()
      await actions.update()
      expect(getState().dialog).toEqual({ type: 'update' })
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

  describe('the actions of the keys', () => {
    const focused = () => focusedPane(getState())
    const steps = (count: number, step: 1 | -1) =>
      Array.from({ length: count }, () => {
        actions.cycleSession(step)
        return focused()
      })

    it('goes around the sessions of the project, also the ones outside the panes', async () => {
      termo.layout = layout({ panes: { a: [1, 3] } })
      await start()
      expect(steps(4, 1)).toEqual([2, 3, 1, 2])
      expect(panes()).toEqual([1, 3, 2])
      expect(steps(3, -1)).toEqual([1, 3, 2])
      expect(currentProject(getState())?.id).toBe('a')
    })

    it('puts one more session in the place of the focused one when the grid is full', async () => {
      termo.sessions = [1, 2, 3, 4, 5].map((id) => session(id, 'a'))
      termo.layout = layout({ panes: { a: [1, 2, 3, 4] } })
      await start()
      actions.focusPaneAt(4)
      expect(steps(2, 1)).toEqual([5, 1])
      expect(panes()).toEqual([1, 2, 3, 5])
    })

    it('starts at one end without a pane, and does nothing without a session', async () => {
      termo.layout = layout({ panes: {} })
      await start()
      actions.cycleSession(-1)
      expect(focused()).toBe(3)
      actions.hidePane(3)
      actions.cycleSession(1)
      expect(focused()).toBe(1)
      termo.projects.push(project('c'))
      termo.emit({ event: 'project.added', data: project('c') })
      actions.selectProject('c')
      const before = getState()
      actions.cycleSession(1)
      expect(getState()).toBe(before)
    })

    it('goes on showing only one pane while going around, and beside', async () => {
      termo.layout = layout({ panes: { a: [1, 2] } })
      await start()
      actions.toggleMaximized()
      expect(steps(3, 1)).toEqual([2, 3, 1])
      actions.focusToward('right')
      expect(focused()).toBe(2)
      expect(getState().maximized).toBe(true)
    })

    it('focuses the pane at a side, and nothing without one', async () => {
      await start()
      actions.focusToward('right')
      expect(focused()).toBe(2)
      actions.focusToward('down')
      expect(focused()).toBe(3)
      const before = getState()
      actions.focusToward('right')
      actions.focusToward('down')
      expect(getState()).toBe(before)
      actions.focusToward('left')
      expect(focused()).toBe(1)
    })

    it('goes back and forth between the last two sessions, across projects', async () => {
      // The first pane of `b` is on the way to the one that is opened, and was never used.
      termo.sessions.push(session(5, 'b'))
      termo.layout = layout({ panes: { a: [1, 2, 3], b: [4, 5] } })
      await start()
      actions.focusPaneAt(2)
      actions.showSession(5)
      const visited = Array.from({ length: 3 }, () => {
        actions.showLastSession()
        return [currentProject(getState())?.id, focused()]
      })
      expect(visited).toEqual([
        ['a', 2],
        ['b', 5],
        ['a', 2]
      ])
    })

    it('goes from Agora to the last session, and brings back one taken out of the panes', async () => {
      await start()
      actions.focusPaneAt(2)
      actions.openNow()
      actions.showLastSession()
      expect([getState().view, focused()]).toEqual(['project', 2])
      actions.hideFocusedPane()
      expect(focused()).toBe(3)
      actions.showLastSession()
      expect([focused(), panes()]).toEqual([2, [1, 3, 2]])
    })

    it('skips the ones that were closed, and stays without another', async () => {
      await start()
      actions.focusPaneAt(2)
      actions.focusPaneAt(3)
      termo.emit({ event: 'session.closed', data: { id: 2 } })
      actions.showLastSession()
      expect(focused()).toBe(1)
      termo.emit({ event: 'session.closed', data: { id: 3 } })
      const before = getState()
      actions.showLastSession()
      expect(getState()).toBe(before)
    })

    it('forgets the last sessions with the engine, which uses their ids again', async () => {
      await start()
      actions.focusPaneAt(2)
      termo.crash()
      termo.sessions = [session(1, 'a'), session(2, 'a')]
      await actions.restart()
      const before = getState()
      actions.showLastSession()
      expect(getState()).toBe(before)
    })

    it('goes around the projects, from Agora too', async () => {
      termo.projects.push(project('c'))
      await start()
      const visit = (step: 1 | -1) => {
        actions.cycleProject(step)
        return currentProject(getState())?.id
      }
      expect([visit(1), visit(1), visit(1), visit(-1)]).toEqual(['b', 'c', 'a', 'c'])
      actions.openNow()
      expect([visit(1), getState().view]).toEqual(['a', 'project'])
    })

    it('goes to Agora and back, asking for the focus', async () => {
      await start()
      actions.toggleNow()
      expect(getState().view).toBe('now')
      const { focusRequest } = getState()
      actions.toggleNow()
      expect(getState()).toMatchObject({ view: 'project', focusRequest: focusRequest + 1 })
    })

    it('creates in the current project, or says that there is none', async () => {
      await start()
      await actions.createInCurrentProject('codex')
      expect(termo.called('createSession')).toEqual([[{ projectId: 'a', kind: 'codex', cols: 80, rows: 24 }]])
      termo.emit({ event: 'project.removed', data: { id: 'a' } })
      termo.emit({ event: 'project.removed', data: { id: 'b' } })
      await actions.createInCurrentProject('shell')
      actions.cycleProject(1)
      expect(termo.called('createSession')).toHaveLength(1)
      expect(getState().toast?.text).toBe('Adicione um projeto antes de abrir uma sessão.')
    })

    it('asks before ending the focused session if it runs, and only then', async () => {
      termo.sessions[1] = session(2, 'a', { status: 'exited', exitCode: 0 })
      await start()
      actions.closeFocusedSession()
      expect(getState().dialog).toEqual({ type: 'close-session', id: 1 })
      expect(termo.called('closeSession')).toEqual([])
      actions.dismissDialog()
      actions.focusPaneAt(2)
      actions.closeFocusedSession()
      expect(getState().dialog).toBeNull()
      expect(termo.called('closeSession')).toEqual([[2]])
    })

    it('does nothing without an engine', async () => {
      await start()
      termo.crash()
      const before = getState()
      actions.cycleSession(1)
      actions.cycleProject(1)
      actions.focusToward('right')
      actions.showLastSession()
      actions.toggleNow()
      actions.closeFocusedSession()
      actions.renameFocusedSession()
      await actions.createInCurrentProject('shell')
      expect(getState()).toBe(before)
    })
  })

  describe('what the person has seen', () => {
    const needs = { ...withAgent('needs'), unread: true }
    /** The focus of the window, as the browser tells it. */
    const focusWindow = (focused: boolean) => {
      vi.mocked(document.hasFocus).mockReturnValue(focused)
      window.dispatchEvent(new Event(focused ? 'focus' : 'blur'))
    }

    it('tells once that the focused session was seen, for each time it calls', async () => {
      await start()
      expect(viewedSession(getState())).toBe(1)
      termo.update(1, needs)
      expect(termo.called('seen')).toEqual([[1]])
      // Still unread: the engine has not answered, or never will.
      termo.update(1, { title: 'outro' })
      actions.focusPaneAt(2)
      actions.focusPaneAt(1)
      expect(termo.called('seen')).toEqual([[1]])
      termo.update(1, { unread: false })
      termo.update(1, { unread: true })
      expect(termo.called('seen')).toEqual([[1], [1]])
    })

    it('waits for the session to be focused', async () => {
      await start()
      termo.update(2, needs)
      termo.update(4, needs)
      expect(termo.called('seen')).toEqual([])
      actions.focusPaneAt(2)
      actions.showSession(4)
      expect(termo.called('seen')).toEqual([[2], [4]])
    })

    it('does not count the first pane of a project as seen on the way to another', async () => {
      termo.sessions = [session(1, 'a'), session(4, 'b', needs), session(5, 'b')]
      termo.layout = layout({ panes: { a: [1], b: [4, 5] } })
      await start()
      actions.showSession(5)
      expect(termo.called('seen')).toEqual([])
    })

    it('waits for the project to be back on screen', async () => {
      await start()
      actions.openNow()
      termo.update(1, needs)
      expect([viewedSession(getState()), termo.called('seen')]).toEqual([null, []])
      actions.selectProject('a')
      expect(termo.called('seen')).toEqual([[1]])
    })

    it('waits for the window to have the focus and be visible', async () => {
      await start()
      focusWindow(false)
      termo.update(1, needs)
      expect(viewedSession(getState())).toBeNull()
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      focusWindow(true)
      expect(termo.called('seen')).toEqual([])
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(termo.called('seen')).toEqual([[1]])
    })

    it('tells it of what was unread at the start, and again to another engine', async () => {
      termo.sessions = [session(1, 'a', needs)]
      await start()
      expect(termo.called('seen')).toEqual([[1]])
      termo.crash()
      termo.sessions = [session(1, 'a', needs)]
      await actions.restart()
      actions.showSession(1)
      expect(termo.called('seen')).toEqual([[1], [1]])
    })

    it('says nothing to an engine from before the update', async () => {
      await start()
      termo.update(1, { title: 'outro' })
      actions.focusPaneAt(2)
      expect(termo.called('seen')).toEqual([])
    })
  })

  describe('the events of the update', () => {
    it('keeps the settings, with their default for an engine without them', async () => {
      await start()
      expect(getState().settings).toEqual({ codexOwnProcess: true })
      termo.emit({ event: 'settings.updated', data: { codexOwnProcess: false } })
      expect(getState().settings).toEqual({ codexOwnProcess: false })
      termo.crash()
      termo.settings = { codexOwnProcess: false }
      await actions.restart()
      expect(getState().settings).toEqual({ codexOwnProcess: false })
    })

    it('ignores the ones it does not need, also while loading', async () => {
      const unknown = [
        { event: 'session.attention', data: { id: 1, status: 'needs' } },
        { event: 'session.skipped', data: { id: 1, offset: 5, prelude: '' } },
        { event: 'something.new', data: {} }
      ] as const
      store.start()
      for (const event of unknown) termo.emit(event as never)
      await settle()
      const before = getState()
      expect(before.sessions).toHaveLength(4)
      for (const event of unknown) termo.emit(event as never)
      expect(getState()).toBe(before)
    })
  })

  describe('a click on a notification', () => {
    it('opens the session, in place of a dialog', async () => {
      await start()
      actions.openNewSession()
      termo.openSession(4)
      expect(getState()).toMatchObject({ dialog: null, layout: { projectId: 'b', panes: { b: [4] } } })
      expect(focusedPane(getState())).toBe(4)
    })

    it('leaves the screen of all the agents, as a new session does', async () => {
      await start()
      actions.openNow()
      termo.openSession(4)
      expect(getState().view).toBe('project')
      actions.openNow()
      await actions.createSession('a', 'shell')
      expect(getState()).toMatchObject({ view: 'project', layout: { projectId: 'a' } })
    })

    it('waits for the state', async () => {
      store.start()
      termo.openSession(4)
      await settle()
      expect(currentProject(getState())?.id).toBe('b')
    })

    it('changes nothing for a session that is gone, or of an engine that is', async () => {
      await start()
      const before = getState()
      termo.openSession(99)
      expect(getState()).toBe(before)
      termo.crash()
      termo.openSession(4)
      termo.sessions = [session(4, 'b')]
      await actions.restart()
      expect(currentProject(getState())?.id).toBe('a')
    })
  })

  describe('an answer that comes before its event', () => {
    /** Keeps the events back, as the two come by different ways. */
    const holdEvents = () => {
      const held: Parameters<FakeTermo['emit']>[0][] = []
      const emit = vi.spyOn(termo, 'emit').mockImplementation((event) => void held.push(event))
      return () => {
        emit.mockRestore()
        for (const event of held) termo.emit(event)
      }
    }

    it('still puts a new session on the screen', async () => {
      await start()
      const release = holdEvents()
      const creating = actions.createSession('b', 'shell')
      await settle()
      expect(getState().creating).toBe(1)
      release()
      await creating
      const id = termo.sessions.at(-1)!.id
      expect(getState()).toMatchObject({ creating: 0, layout: { projectId: 'b' } })
      expect(focusedPane(getState())).toBe(id)
      expect(store.claimUnseen(id)).toBe(true)
    })

    it('still goes to a new project', async () => {
      termo.picked = project('c')
      await start()
      const release = holdEvents()
      const adding = actions.addProject()
      await settle()
      release()
      await adding
      expect(currentProject(getState())?.id).toBe('c')
    })

    it('waits for no session that is gone, nor for an engine that is', async () => {
      await start()
      const before = getState().layout
      const release = holdEvents()
      const closed = actions.createSession('a', 'shell')
      await settle()
      const { id } = termo.sessions.at(-1)!
      termo.emit({ event: 'session.closed', data: { id } })
      release()
      await closed
      expect(getState()).toMatchObject({ creating: 0, layout: before })

      holdEvents()
      const lost = actions.createSession('a', 'shell')
      await settle()
      termo.crash()
      await lost
      expect(getState()).toMatchObject({ creating: 0, phase: 'lost' })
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
