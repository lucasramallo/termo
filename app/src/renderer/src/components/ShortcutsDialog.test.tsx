// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import { App } from '../App'
import { shortcuts } from '../state/shortcuts'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, projectsIn, session } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('the dictionary of shortcuts', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Element.prototype.scrollIntoView = () => {}
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
    termo.services = []
    termo.projects = projectsIn({ api: null, web: null })
    termo.sessions = [session(1, 'api', { title: 'logs' })]
    termo.layout = { version: 1, projectId: 'api', open: ['api'], panes: { api: [1] }, split: 0.5 }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
  })

  async function start() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
    if (termo.sessions.length > 0) await inTerminal()
  }
  const terminal = () => document.querySelector('section.pane textarea')
  const inTerminal = () =>
    waitFor(() => {
      expect(terminal()).toBeTruthy()
      expect(document.activeElement).toBe(terminal())
    })
  /** As on ABNT2. */
  const pressKey = () =>
    fireEvent.keyDown(
      document.activeElement!,
      termo.platform === 'darwin'
        ? { code: 'IntlRo', key: '/', metaKey: true }
        : { code: 'IntlRo', key: '?', ctrlKey: true, shiftKey: true }
    )
  const dialog = () => screen.queryByRole('dialog', { name: 'Atalhos' })
  const button = () => screen.getByRole('button', { name: 'Atalhos do teclado' })
  const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Filtrar atalhos' })
  const groups = () => within(dialog()!).queryAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent)
  const rows = () => within(dialog()!).queryAllByRole('listitem')
  const keysIn = (row: HTMLElement) => [...row.querySelectorAll('kbd kbd')].map(({ textContent }) => textContent)
  /** The keys of each item, by its name. */
  const shown = () => Object.fromEntries(rows().map((row) => [row.querySelector('.name')!.textContent, keysIn(row)]))

  describe('opening and closing', () => {
    it('opens with its key, typing nothing, and Esc goes back to the terminal', async () => {
      await start()
      expect(pressKey()).toBe(false)
      expect(document.activeElement).toBe(field())
      expect(termo.called('input')).toEqual([])
      await user.keyboard('{Escape}')
      expect(dialog()).toBeNull()
      await inTerminal()
    })

    it('opens with the button beside the settings, which tells its key', async () => {
      await start()
      expect(button().title).toBe('Atalhos do teclado (Ctrl+Shift+/)')
      expect(button().getAttribute('aria-keyshortcuts')).toBe('Control+Shift+/')
      expect(button().previousElementSibling).toBe(screen.getByRole('button', { name: 'Configurações' }))
      await user.click(button())
      expect(document.activeElement).toBe(field())
      await user.click(within(dialog()!).getByRole('button', { name: 'Fechar' }))
      expect(dialog()).toBeNull()
      expect(document.activeElement).toBe(button())
    })

    it('opens from the search, and Esc goes back to the terminal', async () => {
      await start()
      await user.keyboard('{Control>}{Shift>}K{/Shift}{/Control}atalhos{Enter}')
      expect(screen.getAllByRole('dialog')).toEqual([dialog()])
      expect(document.activeElement).toBe(field())
      await user.keyboard('{Escape}')
      await inTerminal()
    })

    it('opens in Agora and without a project', async () => {
      termo.projects = []
      termo.sessions = []
      termo.layout = null
      await start()
      pressKey()
      expect(dialog()).toBeTruthy()
      await user.keyboard('{Escape}')
      act(() => store.actions.openNow())
      pressKey()
      expect(dialog()).toBeTruthy()
      await user.keyboard('{Escape}')
      expect(store.getState().view).toBe('now')
    })

    it('does nothing behind a dialog or a menu, nor on top of itself', async () => {
      await start()
      await user.click(screen.getByRole('button', { name: 'Configurações' }))
      expect(pressKey()).toBe(false)
      expect(dialog()).toBeNull()
      await user.keyboard('{Escape}')
      await user.click(screen.getByRole('button', { name: 'Nova sessão em web' }))
      pressKey()
      expect(dialog()).toBeNull()
      expect(screen.getByRole('menu')).toBeTruthy()
      await user.keyboard('{Escape}')
      pressKey()
      await user.keyboard('colar')
      pressKey()
      expect(field().value).toBe('colar')
    })

    it('is there only with the engine, as the settings', async () => {
      await start()
      pressKey()
      act(() => termo.crash())
      expect(dialog()).toBeNull()
      expect(screen.queryByRole('button', { name: 'Atalhos do teclado' })).toBeNull()
      pressKey()
      expect(dialog()).toBeNull()
    })
  })

  describe('the list', () => {
    it('has every shortcut in its group, each group a list with a name', async () => {
      await start()
      pressKey()
      expect(groups()).toEqual(['Sessões', 'Painéis', 'Projetos e áreas', 'Terminal', 'Geral'])
      const inGroup = (name: string) =>
        within(within(dialog()!).getByRole('list', { name }))
          .getAllByRole('listitem')
          .map((row) => row.querySelector('.name')!.textContent)
      const labels = (group: string) => shortcuts.filter((item) => item.group === group).map(({ label }) => label)
      expect(inGroup('Sessões')).toEqual(labels('sessions'))
      expect(inGroup('Painéis')).toEqual(labels('panes'))
      expect(inGroup('Projetos e áreas')).toEqual(labels('projects'))
      expect(inGroup('Terminal')).toEqual(labels('terminal'))
      expect(inGroup('Geral')).toEqual(labels('general'))
      expect(rows()).toHaveLength(shortcuts.length)
    })

    it('does not have the one of the areas with an engine that has none, nor without a project', async () => {
      termo.projects = [project('api')]
      await start()
      pressKey()
      expect(rows()).toHaveLength(shortcuts.length - 1)
      expect(Object.keys(shown())).not.toContain('Trocar de área')
      act(() => termo.emit({ event: 'project.removed', data: { id: 'api' } }))
      expect(Object.keys(shown())).not.toContain('Trocar de área')
      act(() => termo.emit({ event: 'project.added', data: project('novo', undefined, null) }))
      expect(shown()).toMatchObject({ 'Trocar de área': ['Ctrl', 'Shift', 'S'] })
    })

    it('does not have the one of the Painel with an engine that has no services', async () => {
      termo.services = undefined
      await start()
      pressKey()
      expect(rows()).toHaveLength(shortcuts.length - 1)
      expect(Object.keys(shown())).not.toContain('Alternar entre Terminais e Painel')
    })

    it('has the keys of Linux and Windows', async () => {
      await start()
      pressKey()
      expect(shown()).toMatchObject({
        'Nova sessão': ['Ctrl', 'Shift', 'T'],
        'Ir para o painel ao lado': ['Ctrl', 'Shift', '←', '↑', '↓', '→'],
        'Ir para o painel 1 a 4': ['Alt', '1', '2', '3', '4'],
        'Abrir os atalhos do teclado': ['Ctrl', 'Shift', '/'],
        'Abrir um link do terminal': ['Ctrl', 'clique']
      })
      expect(dialog()!.textContent).not.toMatch(/Cmd|Option/)
    })

    it('has the keys of macOS there', async () => {
      termo.platform = 'darwin'
      await start()
      expect(button().title).toBe('Atalhos do teclado (Cmd+/)')
      pressKey()
      expect(shown()).toMatchObject({
        'Nova sessão': ['Cmd', 'T'],
        'Ir para o painel ao lado': ['Cmd', 'Option', '←', '↑', '↓', '→'],
        'Próxima sessão do projeto': ['Ctrl', 'Tab'],
        'Abrir os atalhos do teclado': ['Cmd', '/']
      })
    })
  })

  describe('filtering', () => {
    it('goes by name and by keys, without the groups that have nothing', async () => {
      await start()
      pressKey()
      await user.keyboard('ULTIMA')
      expect(groups()).toEqual(['Sessões'])
      expect(Object.keys(shown())).toEqual(['Voltar à última sessão'])
      await user.clear(field())
      await user.keyboard('ctrl+shift+t')
      expect(Object.keys(shown())).toEqual(['Nova sessão'])
      await user.clear(field())
      expect(rows()).toHaveLength(shortcuts.length)
    })

    it('says that there is nothing', async () => {
      await start()
      pressKey()
      const status = within(dialog()!).getByRole('status')
      expect(status.textContent).toBe('')
      await user.keyboard('xyz')
      expect([groups(), rows()]).toEqual([[], []])
      expect(status.textContent).toBe('Nenhum atalho com esse nome ou essas teclas.')
      await user.keyboard('{Enter}{ArrowDown}')
      expect(dialog()).toBeTruthy()
    })
  })

  describe('scrolling', () => {
    const list = () => dialog()!.querySelector<HTMLElement>('.shortcut-groups')!

    it('goes with the arrows and the pages, with the focus in the field', async () => {
      await start()
      pressKey()
      vi.spyOn(list(), 'clientHeight', 'get').mockReturnValue(400)
      await user.keyboard('{ArrowDown}{ArrowDown}')
      const two = list().scrollTop
      expect(two).toBeGreaterThan(0)
      await user.keyboard('{ArrowUp}')
      expect(list().scrollTop).toBe(two / 2)
      await user.keyboard('{PageDown}')
      // A little less than what is on screen, to go on reading.
      expect(list().scrollTop - two / 2).toBeGreaterThan(300)
      expect(list().scrollTop - two / 2).toBeLessThan(400)
      await user.keyboard('{PageUp}')
      expect(list().scrollTop).toBe(two / 2)
      expect(document.activeElement).toBe(field())
      await user.keyboard('n')
      expect(list().scrollTop).toBe(0)
    })

    it('leaves the other keys to the field, and to an input method', async () => {
      await start()
      pressKey()
      for (const init of [
        { key: 'Home' },
        { key: 'ArrowLeft' },
        { key: 'ArrowDown', shiftKey: true },
        { key: 'ArrowDown', ctrlKey: true, shiftKey: true },
        { key: 'ArrowDown', keyCode: 229 }
      ]) {
        expect(fireEvent.keyDown(field(), init), JSON.stringify(init)).toBe(true)
      }
      fireEvent(field(), createEvent.keyDown(field(), { key: 'ArrowDown', isComposing: true }))
      expect(list().scrollTop).toBe(0)
    })

    it('keeps the focus in the field after a click on the list', async () => {
      await start()
      pressKey()
      expect(fireEvent.mouseDown(rows()[0]!)).toBe(false)
      expect(fireEvent.mouseDown(field())).toBe(true)
    })
  })
})
