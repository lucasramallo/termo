// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, session, withAgent } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('the search and the shortcuts', () => {
  let termo: FakeTermo
  let store: Store
  let scrolled: (string | null)[]
  const user = userEvent.setup()

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    scrolled = []
    // Not in jsdom.
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.textContent)
    }
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
    termo.projects = [project('api'), project('web')]
    termo.sessions = [
      session(1, 'api', { title: 'logs' }),
      session(2, 'api', { title: 'migração', kind: 'claude', ...withAgent('needs', { since: 20 }) }),
      session(3, 'web', { title: 'deploy', kind: 'codex', ...withAgent('needs', { since: 10, name: 'codex' }) }),
      session(4, 'web', { title: 'revisão', kind: 'claude', ...withAgent('done', { since: 5 }) })
    ]
    termo.layout = { version: 1, projectId: 'api', open: ['api'], panes: { api: [1, 2] }, split: 0.5 }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
  })

  async function open() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(document.activeElement).toBe(terminalOf('logs')))
  }
  const SEARCH = '{Control>}{Shift>}K{/Shift}{/Control}'
  const NEXT = '{Control>}{Shift>}J{/Shift}{/Control}'
  const terminalOf = (name: string) =>
    [...document.querySelectorAll('section.pane')]
      .find((pane) => pane.getAttribute('aria-label')!.startsWith(name))
      ?.querySelector('textarea') ?? null
  const dialog = () => screen.queryByRole('dialog', { name: 'Buscar' })
  const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Buscar sessão, projeto ou ação' })
  const options = () => screen.queryAllByRole('option')
  const names = () => options().map((option) => option.querySelector('.name')!.textContent)
  /** The one that Enter opens, as a screen reader and as the eyes find it. */
  const active = () => {
    const chosen = options().filter((option) => option.getAttribute('aria-selected') === 'true')
    expect(chosen.map(({ id }) => id)).toEqual([field().getAttribute('aria-activedescendant')].filter(Boolean))
    return chosen[0]?.querySelector('.name')!.textContent ?? null
  }
  const toast = () => screen.getByRole('status', { name: 'Avisos' }).textContent
  const update = (...args: Parameters<FakeTermo['update']>) => act(() => void termo.update(...args))

  describe('opening and closing', () => {
    it('opens from a terminal, sending nothing to the program, and goes back to it with Esc', async () => {
      await open()
      await user.keyboard(SEARCH)
      expect(document.activeElement).toBe(field())
      const typed = termo.called('input').map(([, data]) => data)
      expect(typed.filter((data) => /^[kj]$/i.test(String(data)))).toEqual([])
      expect(field().getAttribute('aria-controls')).toBe(screen.getByRole('listbox', { name: 'Resultados' }).id)
      expect(field().getAttribute('aria-expanded')).toBe('true')
      expect([names()[0], names()[1], active()]).toEqual(['deploy', 'migração', 'deploy'])
      await user.keyboard('{Escape}')
      expect(dialog()).toBeNull()
      expect(document.activeElement).toBe(terminalOf('logs'))
    })

    it('opens from the side bar, and goes back to its button', async () => {
      await open()
      const button = screen.getByRole('button', { name: 'Buscar' })
      expect(button.title).toBe('Buscar (Ctrl+Shift+K)')
      expect(button.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+K')
      await user.click(button)
      expect(document.activeElement).toBe(field())
      await user.keyboard('{Escape}')
      expect(document.activeElement).toBe(button)
    })

    it('uses the keys of macOS there', async () => {
      termo.platform = 'darwin'
      await open()
      const button = screen.getByRole('button', { name: 'Buscar' })
      expect([button.title, button.getAttribute('aria-keyshortcuts')]).toEqual(['Buscar (Cmd+K)', 'Meta+K'])
      await user.keyboard('{Meta>}k{/Meta}')
      expect(dialog()).toBeTruthy()
    })

    it('does nothing behind a dialog or a menu, nor on top of itself', async () => {
      await open()
      await user.click(screen.getByRole('button', { name: 'Configurações' }))
      await user.keyboard(SEARCH + NEXT)
      expect(dialog()).toBeNull()
      expect(store.getState()).toMatchObject({ dialog: { type: 'settings' }, layout: { projectId: 'api' } })
      await user.keyboard('{Escape}')
      await user.click(screen.getByRole('button', { name: 'Nova sessão em web' }))
      await user.keyboard(SEARCH + NEXT)
      expect(dialog()).toBeNull()
      expect(store.getState().layout.projectId).toBe('api')
      await user.keyboard('{Escape}')
      await user.keyboard(`${SEARCH}web${SEARCH}${NEXT}`)
      expect(field().value).toBe('web')
      expect(store.getState().layout.projectId).toBe('api')
    })

    it('goes away with the engine', async () => {
      await open()
      await user.keyboard(SEARCH)
      act(() => termo.crash())
      expect(dialog()).toBeNull()
      await user.keyboard(SEARCH + NEXT)
      expect(dialog()).toBeNull()
      expect(toast()).toBe('')
    })

    it('leaves the focus in a terminal even if the one it came from is gone', async () => {
      await open()
      await user.keyboard(SEARCH)
      await act(() => termo.closeSession(1))
      await user.keyboard('{Escape}')
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('migração')))
    })
  })

  describe('choosing', () => {
    it('opens a session of another project, with the focus in its terminal', async () => {
      await open()
      await user.keyboard(`${SEARCH}dep web{Enter}`)
      expect(dialog()).toBeNull()
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('web')
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('deploy')))
    })

    it('goes from Agora to the project', async () => {
      await open()
      act(() => store.actions.openNow())
      await user.keyboard(`${SEARCH}logs{Enter}`)
      expect(store.getState().view).toBe('project')
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('logs')))
      act(() => store.actions.openNow())
      await user.keyboard(`${SEARCH}{Escape}`)
      expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Agora' }))
    })

    it('opens a project and does the actions', async () => {
      await open()
      await user.keyboard(`${SEARCH}web{Enter}`)
      expect(store.getState().layout.projectId).toBe('web')
      await user.keyboard(`${SEARCH}nova codex{Enter}`)
      expect(termo.called('createSession')).toMatchObject([[{ projectId: 'web', kind: 'codex' }]])
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('codex')))
      await user.keyboard(`${SEARCH}agora{Enter}`)
      expect(store.getState().view).toBe('now')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Agora' })))
    })

    it('goes around with the arrows, and leaves the other keys to the field', async () => {
      await open()
      await user.keyboard(`${SEARCH}re`)
      const first = names()[0]!
      const last = names().at(-1)!
      expect(first).toBe('revisão')
      expect(names().length).toBeGreaterThan(1)
      await user.keyboard('{ArrowUp}')
      expect(active()).toBe(last)
      expect(scrolled.at(-1)).toContain(last)
      await user.keyboard('{ArrowDown}')
      expect(active()).toBe(first)
      for (const key of ['Home', 'End', 'ArrowLeft']) expect(fireEvent.keyDown(field(), { key })).toBe(true)
      expect(fireEvent.keyDown(field(), { key: 'ArrowUp', shiftKey: true })).toBe(true)
      expect(active()).toBe(first)
    })

    it('starts again from the best result with each letter', async () => {
      await open()
      await user.keyboard(`${SEARCH}{ArrowDown}{ArrowDown}m`)
      expect(active()).toBe('migração')
    })

    it('chooses with the mouse, keeping the focus in the field', async () => {
      await open()
      await user.keyboard(SEARCH)
      const option = options().find((option) => option.textContent!.startsWith('logs'))!
      // Under a mouse that is still, a list that moves chooses nothing.
      fireEvent.mouseOver(option)
      expect(active()).toBe('deploy')
      fireEvent.mouseMove(option)
      expect(active()).toBe('logs')
      expect(fireEvent.mouseDown(option)).toBe(false)
      expect(fireEvent.mouseDown(field())).toBe(true)
      fireEvent.click(option)
      expect(dialog()).toBeNull()
      expect(store.getState().focusedId).toBe(1)
    })

    it('does not take Enter from an input method, nor one that is held down', async () => {
      await open()
      await user.keyboard(SEARCH)
      const composing = createEvent.keyDown(field(), { key: 'Enter', isComposing: true })
      fireEvent(field(), composing)
      fireEvent.keyDown(field(), { key: 'Enter', keyCode: 229 })
      fireEvent.keyDown(field(), { key: 'ArrowDown', isComposing: true })
      fireEvent.keyDown(field(), { key: 'Enter', repeat: true })
      expect(dialog()).toBeTruthy()
      expect(active()).toBe('deploy')
    })

    it('says that there are no results', async () => {
      await open()
      await user.keyboard(`${SEARCH}xyz`)
      expect(options()).toEqual([])
      expect(active()).toBeNull()
      expect(field().getAttribute('aria-expanded')).toBe('false')
      expect(within(dialog()!).getByRole('status').textContent).toMatch(/^Nada com esse nome/)
      await user.keyboard('{ArrowDown}{Enter}')
      expect(dialog()).toBeTruthy()
      await user.clear(field())
      expect(active()).toBe('deploy')
      expect(within(dialog()!).getByRole('status').textContent).toBe('')
    })
  })

  describe('while the agents go on', () => {
    it('stays on the same item when the list changes its order', async () => {
      await open()
      await user.keyboard(SEARCH)
      expect(active()).toBe('deploy')
      const before = scrolled.length
      update(3, withAgent('working', { name: 'codex' }))
      expect(names().slice(0, 2)).toEqual(['migração', 'deploy'])
      expect(active()).toBe('deploy')
      expect(scrolled.length).toBeGreaterThan(before)
      await user.keyboard('{Enter}')
      expect(store.getState().focusedId).toBe(3)
    })

    it('opens nothing in the place of an item that is gone', async () => {
      await open()
      await user.keyboard(SEARCH)
      await act(() => termo.closeSession(3))
      expect(active()).toBeNull()
      await user.keyboard('{Enter}')
      expect(dialog()).toBeTruthy()
      expect(store.getState().layout.projectId).toBe('api')
      await user.keyboard('{ArrowDown}')
      expect(active()).toBe('migração')
      await user.keyboard('{Enter}')
      expect(store.getState().focusedId).toBe(2)
    })
  })

  describe('the next one that waits', () => {
    it('goes around from the session on screen, across projects', async () => {
      await open()
      await user.keyboard(NEXT)
      expect(store.getState()).toMatchObject({ focusedId: 3, layout: { projectId: 'web' } })
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('deploy')))
      await user.keyboard(NEXT)
      expect(store.getState()).toMatchObject({ focusedId: 2, layout: { projectId: 'api' } })
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('migração')))
      await user.keyboard(NEXT)
      expect(store.getState().focusedId).toBe(3)
    })

    it('goes from Agora to the one that waits for longer', async () => {
      await open()
      await user.keyboard(NEXT)
      expect(store.getState().focusedId).toBe(3)
      act(() => store.actions.openNow())
      await user.keyboard(NEXT)
      expect(store.getState()).toMatchObject({ view: 'project', focusedId: 3 })
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('deploy')))
    })

    it('says that none waits', async () => {
      termo.sessions = [session(1, 'api', { title: 'logs' })]
      await open()
      await user.keyboard(NEXT)
      expect(toast()).toBe('Nenhuma sessão precisa de você.')
      expect(document.activeElement).toBe(terminalOf('logs'))
    })

    it('saves a name being typed, and takes the focus to the terminal', async () => {
      await open()
      act(() => screen.getByRole('button', { name: /^logs/ }).focus())
      await user.keyboard(`{F2}novo${NEXT}`)
      expect(termo.called('renameSession')).toEqual([[1, 'novo']])
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('deploy')))
    })
  })
})
