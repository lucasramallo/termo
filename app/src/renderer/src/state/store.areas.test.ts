// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Layout } from '../../../shared/api'
import { FakeTermo, project, projectsIn, session, withAgent } from '../test-support/fake-termo'
import { createStore, focusedPane, type Store, viewedSession } from './store'

describe('the areas in the store', () => {
  let termo: FakeTermo
  let store: Store
  let actions: Store['actions']
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const start = async (change: Partial<Layout> = {}) => {
    termo.layout = {
      version: 1,
      projectId: 'a',
      open: ['a'],
      panes: { a: [1, 2], b: [3], c: [4], d: [5] },
      split: 0.56,
      ...change
    }
    store.start()
    await settle()
  }
  const getState = () => store.getState()
  /** The area chosen and the project on screen. */
  const place = () => [getState().layout.area ?? null, getState().layout.projectId]
  const emit = (areas: Record<string, string | null>) =>
    termo.emit({ event: 'projects.updated', data: { projects: projectsIn(areas) } })
  const names = () => Object.fromEntries(getState().projects.map(({ id, area }) => [id, area]))

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    termo = new FakeTermo()
    termo.projects = projectsIn({ a: 'X', b: 'X', c: 'Y', d: null })
    termo.sessions = [session(1, 'a'), session(2, 'a'), session(3, 'b'), session(4, 'c'), session(5, 'd')]
    store = createStore(termo)
    actions = store.actions
  })
  afterEach(() => {
    store.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('choosing one', () => {
    it('opens its first project and then the last one used in it, focusing the terminal', async () => {
      await start()
      const { focusRequest } = getState()
      actions.chooseArea('Y')
      expect([place(), focusedPane(getState())]).toEqual([['Y', 'c'], 4])
      expect(getState().focusRequest).toBeGreaterThan(focusRequest)
      actions.chooseArea('X')
      expect(place()).toEqual(['X', 'a'])
      actions.selectProject('b')
      actions.chooseArea('Y')
      actions.chooseArea('X')
      expect([place(), focusedPane(getState())]).toEqual([['X', 'b'], 3])
    })

    it('counts as used what was opened with all of them on screen', async () => {
      await start()
      actions.showSession(3)
      actions.showSession(4)
      actions.chooseArea('X')
      expect(place()).toEqual(['X', 'b'])
    })

    it('stays in the project, with its focus and its only pane, if it is of the area', async () => {
      await start()
      actions.focusPane(2)
      actions.toggleMaximized()
      for (const area of ['X', null]) {
        actions.chooseArea(area)
        expect(place()).toEqual([area, 'a'])
        expect(getState()).toMatchObject({ focusedId: 2, maximized: true })
      }
      actions.chooseArea('Y')
      expect(getState().maximized).toBe(false)
    })

    it('stays in Agora, where going back leads to the area', async () => {
      await start()
      actions.openNow()
      actions.chooseArea('Y')
      expect([getState().view, ...place()]).toEqual(['now', 'Y', 'c'])
      expect(viewedSession(getState())).toBeNull()
      actions.toggleNow()
      expect(viewedSession(getState())).toBe(4)
    })

    it('ignores one that is not there', async () => {
      await start()
      actions.chooseArea('Z')
      expect(place()).toEqual([null, 'a'])
    })

    it('is saved with the layout, and kept for the next time', async () => {
      await start()
      actions.chooseArea('Y')
      await vi.advanceTimersByTimeAsync(1000)
      expect(termo.saved.at(-1)).toMatchObject({ area: 'Y', projectId: 'c', areaProjects: { X: 'a', Y: 'c' } })
      store.stop()
      termo.layout = termo.saved.at(-1)!
      store = createStore(termo)
      store.start()
      await settle()
      expect(place()).toEqual(['Y', 'c'])
      expect(getState().layout.areaProjects).toEqual({ X: 'a', Y: 'c' })
    })

    it('leads the last session back to its own area', async () => {
      await start({ area: 'X' })
      actions.chooseArea('Y')
      actions.showLastSession()
      expect([place(), getState().focusedId]).toEqual([['X', 'a'], 1])
      actions.showLastSession()
      expect([place(), getState().focusedId]).toEqual([['Y', 'c'], 4])
    })
  })

  describe('opening what is outside the area', () => {
    const ways: [string, () => void][] = [
      ['selecting the project', () => actions.selectProject('c')],
      ['showing the session', () => actions.showSession(4)],
      ['a notification', () => termo.openSession(4)],
      ['the next that waits', () => actions.showNextWaiting()]
    ]
    it.each(ways)('goes to the area of the project: %s', async (_, open) => {
      termo.sessions = termo.sessions.map((s) => (s.id === 4 ? { ...s, ...withAgent('needs') } : s))
      await start({ area: 'X' })
      open()
      expect(place()).toEqual(['Y', 'c'])
    })

    it('goes to all of them for a project without an area', async () => {
      await start({ area: 'X' })
      actions.showSession(5)
      expect(place()).toEqual([null, 'd'])
    })

    it('stays in the area for what is in it, and in all of them', async () => {
      await start({ area: 'X' })
      actions.showSession(3)
      expect(place()).toEqual(['X', 'b'])
      actions.chooseArea(null)
      actions.selectProject('c')
      expect(place()).toEqual([null, 'c'])
    })

    it('goes to the area of a new session', async () => {
      await start({ area: 'X' })
      await actions.createSession('c', 'shell')
      expect(place()).toEqual(['Y', 'c'])
    })
  })

  it('goes around the projects of the area only', async () => {
    await start({ area: 'X' })
    const visit = (step: 1 | -1) => {
      actions.cycleProject(step)
      return getState().layout.projectId
    }
    expect([visit(1), visit(1), visit(-1)]).toEqual(['b', 'a', 'b'])
    actions.chooseArea('Y')
    expect([visit(1), visit(-1)]).toEqual(['c', 'c'])
    actions.chooseArea(null)
    expect([visit(1), visit(1)]).toEqual(['d', 'a'])
    expect(place()).toEqual([null, 'a'])
  })

  it('tells of the sessions of every area', async () => {
    await start({ area: 'X' })
    termo.update(4, { ...withAgent('needs'), unread: true })
    termo.emit({ event: 'session.attention', data: { id: 4, status: 'needs' } })
    expect(getState().alerts).toMatchObject([{ id: 4 }])
  })

  describe('adding a project', () => {
    it('puts it in the area on screen', async () => {
      await start({ area: 'Y', projectId: 'c' })
      termo.picked = project('novo', undefined, null)
      await actions.addProject()
      expect(termo.called('addProject')).toEqual([['Y']])
      expect(place()).toEqual(['Y', 'novo'])
    })

    it('goes to the area of one that was there, which keeps it', async () => {
      await start({ area: 'Y', projectId: 'c' })
      termo.picked = project('b')
      await actions.addProject()
      expect(place()).toEqual(['X', 'b'])
    })

    it('says no area with all of them on screen', async () => {
      await start()
      termo.picked = project('novo', undefined, null)
      await actions.addProject()
      expect(termo.called('addProject')).toEqual([[]])
    })
  })

  describe('a change made by another window', () => {
    it('goes with the new name of the area', async () => {
      await start({ area: 'X', areaProjects: { X: 'b', Y: 'c' } })
      emit({ a: 'Z', b: 'Z', c: 'Y', d: null })
      expect(place()).toEqual(['Z', 'a'])
      expect(getState().layout.areaProjects).toEqual({ Z: 'a', Y: 'c' })
    })

    it('goes with the new name in Agora, also when the project on screen left it', async () => {
      await start({ area: 'X' })
      actions.openNow()
      emit({ a: null, b: 'Z', c: 'Y', d: null })
      expect([getState().view, ...place()]).toEqual(['now', 'Z', 'b'])
    })

    it('goes back to all of them when the area is deleted, in the same project', async () => {
      await start({ area: 'X' })
      actions.focusPane(2)
      actions.toggleMaximized()
      emit({ a: null, b: null, c: 'Y', d: null })
      expect(place()).toEqual([null, 'a'])
      expect(getState()).toMatchObject({ focusedId: 2, maximized: true })
    })

    it('goes with the project on screen to its new area, keeping its focus', async () => {
      await start({ area: 'X' })
      actions.focusPane(2)
      actions.toggleMaximized()
      emit({ a: 'Y', b: 'X', c: 'Y', d: null })
      expect(place()).toEqual(['Y', 'a'])
      expect(getState()).toMatchObject({ focusedId: 2, maximized: true })
      emit({ a: null, b: 'X', c: 'Y', d: null })
      expect(place()).toEqual([null, 'a'])
    })

    it('stays in the area in Agora, where the project is not on screen', async () => {
      await start({ area: 'X' })
      actions.focusPane(2)
      actions.toggleMaximized()
      actions.openNow()
      emit({ a: 'Y', b: 'X', c: 'Y', d: null })
      expect(place()).toEqual(['X', 'b'])
      expect(getState()).toMatchObject({ focusedId: null, maximized: false })
    })

    it('keeps the project in Agora when the area is gone', async () => {
      await start({ area: 'X', projectId: 'b' })
      actions.openNow()
      emit({ a: null, b: null, c: 'Y', d: null })
      expect(place()).toEqual([null, 'b'])
      actions.chooseArea('Y')
      // Its last project goes to another area that was there.
      emit({ a: 'X', b: null, c: 'Y', d: null })
      emit({ a: 'X', b: null, c: 'X', d: null })
      expect(place()).toEqual([null, 'c'])
      actions.toggleNow()
      expect(focusedPane(getState())).toBe(4)
    })

    it('stays in the area when its project on screen is removed, and leaves it with the last one', async () => {
      await start({ area: 'X' })
      actions.toggleMaximized()
      termo.emit({ event: 'project.removed', data: { id: 'a' } })
      expect([place(), getState().maximized]).toEqual([['X', 'b'], false])
      termo.emit({ event: 'project.removed', data: { id: 'b' } })
      expect(place()).toEqual([null, 'c'])
    })

    it('counts when it arrives before the state', async () => {
      const reply = Promise.withResolvers<Awaited<ReturnType<FakeTermo['state']>>>()
      const snapshot = await termo.state()
      termo.state = () => reply.promise
      await start({ area: 'X' })
      emit({ a: 'Z', b: 'Z', c: 'Y', d: null })
      expect(getState().phase).toBe('connecting')
      reply.resolve(snapshot)
      await settle()
      expect(place()).toEqual(['Z', 'a'])
    })

    it('keeps an open dialog on its area, and closes it when the area is gone', async () => {
      await start()
      actions.openArea('X')
      emit({ a: 'Z', b: 'Z', c: 'Y', d: null })
      expect(getState().dialog).toMatchObject({ type: 'area', area: 'Z' })
      emit({ a: null, b: null, c: 'Y', d: null })
      expect(getState().dialog).toBeNull()
    })
  })

  describe('without the engine', () => {
    it('keeps the area until the state arrives', async () => {
      await start({ area: 'Y', projectId: 'c' })
      termo.crash()
      expect(place()).toEqual(['Y', 'c'])
      termo.setStatus('connected')
      await settle()
      expect(place()).toEqual(['Y', 'c'])
    })

    it('goes back to all of them if the next one has no areas', async () => {
      await start({ area: 'Y', projectId: 'c' })
      termo.crash()
      termo.projects = ['a', 'b', 'c', 'd'].map((id) => project(id))
      termo.setStatus('connected')
      await settle()
      expect(place()).toEqual([null, 'c'])
    })
  })

  describe('with an engine from before there were areas', () => {
    it('asks it for nothing about them', async () => {
      termo.projects = ['a', 'b'].map((id) => project(id))
      await start({ area: 'X' })
      termo.picked = project('c')
      actions.openAreas()
      actions.openArea(null)
      actions.chooseArea('X')
      await actions.addProject()
      await actions.moveToArea('a', null)
      await actions.moveToArea('a', 'X')
      await actions.saveArea({ name: 'X', projects: ['a'] })
      expect(termo.called('addProject')).toEqual([[]])
      expect(termo.called('setArea')).toEqual([])
      expect(getState()).toMatchObject({ dialog: null, areasRequest: 0, layout: { area: null, projectId: 'c' } })
    })

    it('finds out with the first project', async () => {
      termo.projects = []
      termo.sessions = []
      await start()
      actions.openAreas()
      expect(getState().areasRequest).toBe(0)
      termo.picked = project('a', undefined, null)
      await actions.addProject()
      expect(termo.called('addProject')).toEqual([[]])
      actions.openAreas()
      expect(getState().areasRequest).toBe(1)
    })
  })

  describe('changing them', () => {
    it('moves a project with all the others of the area, as they are now', async () => {
      await start()
      emit({ a: 'X', b: 'Y', c: 'Y', d: null })
      termo.projects = getState().projects
      await actions.moveToArea('d', 'Y')
      expect(termo.called('setArea').at(-1)).toEqual([{ name: 'Y', previous: 'Y', projects: ['b', 'c', 'd'] }])
      expect(names()).toEqual({ a: 'X', b: 'Y', c: 'Y', d: 'Y' })
    })

    it('takes a project out, and the area with its last one', async () => {
      await start({ area: 'X' })
      await actions.moveToArea('b', null)
      expect(termo.called('setArea').at(-1)).toEqual([{ name: 'X', previous: 'X', projects: ['a'] }])
      expect(place()).toEqual(['X', 'a'])
      await actions.moveToArea('a', null)
      expect(termo.called('setArea').at(-1)).toEqual([{ name: 'X', previous: 'X', projects: [] }])
      expect(place()).toEqual([null, 'a'])
    })

    it('asks nothing to move a project to where it is', async () => {
      await start()
      await actions.moveToArea('a', 'X')
      await actions.moveToArea('d', null)
      expect(termo.called('setArea')).toEqual([])
    })

    it('says why a project was not moved', async () => {
      await start()
      termo.errors.setArea = 'A área não existe mais.'
      await actions.moveToArea('d', 'Y')
      expect(getState().toast?.text).toBe('A área não existe mais.')
    })

    it('never sends a new area with the name of another, which would lose its projects', async () => {
      await start()
      actions.openArea(null)
      for (const name of ['X', ' x ', 'y']) {
        expect(await actions.saveArea({ name, projects: ['d'] })).toBe('Já existe uma área com esse nome.')
      }
      expect(termo.called('setArea')).toEqual([])
      expect(getState().dialog).toMatchObject({ type: 'area' })
    })

    it('refuses one without projects, which would not exist', async () => {
      await start()
      expect(await actions.saveArea({ name: 'Nova', projects: [] })).toBe('Marque pelo menos um projeto.')
      expect(await actions.saveArea({ name: 'X', previous: 'X', projects: [] })).toBe('Marque pelo menos um projeto.')
      expect(termo.called('setArea')).toEqual([])
    })

    it('opens a new area, unless it came from a project', async () => {
      await start()
      actions.openArea(null)
      expect(await actions.saveArea({ name: ' Nova ', projects: ['d'] })).toBeNull()
      expect(termo.called('setArea')).toEqual([[{ name: 'Nova', projects: ['d'] }]])
      expect([place(), getState().dialog]).toEqual([['Nova', 'd'], null])
      actions.chooseArea(null)
      actions.openArea(null, 'c')
      await actions.saveArea({ name: 'Outra', projects: ['c'] })
      expect([place(), getState().dialog]).toEqual([[null, 'd'], null])
    })

    it('renames the one on screen', async () => {
      await start({ area: 'X' })
      actions.openArea('X')
      expect(await actions.saveArea({ name: 'x', previous: 'X', projects: ['a', 'b'] })).toBeNull()
      expect(termo.called('setArea')).toEqual([[{ name: 'x', previous: 'X', projects: ['a', 'b'] }]])
      expect(place()).toEqual(['x', 'a'])
    })

    it('deletes one, keeping its projects', async () => {
      await start({ area: 'X' })
      actions.openArea('X')
      expect(await actions.deleteArea('X')).toBeNull()
      expect(termo.called('setArea')).toEqual([[{ name: 'X', previous: 'X', projects: [] }]])
      expect(names()).toEqual({ a: null, b: null, c: 'Y', d: null })
      expect([place(), getState().dialog]).toEqual([[null, 'a'], null])
    })

    it('leaves the dialog open with what the engine refused, or tells it if the dialog is gone', async () => {
      await start()
      actions.openArea('X')
      termo.errors.setArea = 'Não foi possível salvar os projetos: disco cheio'
      expect(await actions.saveArea({ name: 'Z', previous: 'X', projects: ['a'] })).toBe(termo.errors.setArea)
      expect([getState().dialog?.type, getState().toast]).toEqual(['area', null])
      const saving = actions.saveArea({ name: 'Z', previous: 'X', projects: ['a'] })
      actions.dismissDialog()
      actions.openSettings()
      expect(await saving).toBeNull()
      expect(getState()).toMatchObject({ dialog: { type: 'settings' }, toast: { text: termo.errors.setArea } })
    })

    it.each([null, 'X', 'Y'])('leaves alone a dialog opened after the one that asked: %s', async (area) => {
      await start()
      const late = async (reply: () => void, request: () => Promise<string | null>) => {
        actions.openArea('X')
        const { promise, resolve } = Promise.withResolvers<void>()
        const setArea = termo.setArea.bind(termo)
        vi.spyOn(termo, 'setArea').mockImplementationOnce((change) => promise.then(() => setArea(change)))
        const saving = request()
        actions.dismissDialog()
        actions.openArea(area)
        reply()
        resolve()
        expect(await saving).toBeNull()
      }
      const save = () => actions.saveArea({ name: 'Z', previous: 'X', projects: ['a', 'b'] })
      await late(() => (termo.errors.setArea = 'disco cheio'), save)
      expect(getState()).toMatchObject({ dialog: { type: 'area', area }, toast: { text: 'disco cheio' } })
      await late(() => delete termo.errors.setArea, save)
      // Also when it is of the same area, which has another name by then.
      expect(getState().dialog).toMatchObject({ type: 'area', area: area === 'X' ? 'Z' : area })
    })

    it('closes the dialog that asked, although the area got another name meanwhile', async () => {
      await start()
      actions.openArea('X')
      emit({ a: 'W', b: 'W', c: 'Y', d: null })
      termo.projects = getState().projects
      await actions.saveArea({ name: 'Z', previous: 'W', projects: ['a'] })
      expect(getState().dialog).toBeNull()
    })
  })
})
