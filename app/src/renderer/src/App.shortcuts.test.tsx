// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './test-support/fake-xterm'
import { App } from './App'
import { createStore, type Store } from './state/store'
import { FakeTermo, project, session } from './test-support/fake-termo'
import './test-support/dialog'

/** Each key as the browser tells it, with Ctrl and Shift on ABNT2. */
const keys = {
  '1': ['Digit1', '!'],
  '2': ['Digit2', '@'],
  '3': ['Digit3', '#'],
  a: ['KeyA', 'A'],
  k: ['KeyK', 'K'],
  o: ['KeyO', 'O'],
  q: ['KeyQ', 'Q'],
  r: ['KeyR', 'R'],
  t: ['KeyT', 'T'],
  ',': ['Comma', '<'],
  '/': ['IntlRo', '?'],
  tab: ['Tab', 'Tab'],
  left: ['ArrowLeft', 'ArrowLeft'],
  right: ['ArrowRight', 'ArrowRight'],
  down: ['ArrowDown', 'ArrowDown'],
  pageup: ['PageUp', 'PageUp'],
  pagedown: ['PageDown', 'PageDown']
} as const

describe('the shortcuts', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Element.prototype.scrollIntoView = () => {}
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
    termo.projects = [project('api'), project('web'), project('vazio')]
    termo.sessions = [
      session(1, 'api', { title: 'logs' }),
      session(2, 'api', { title: 'testes' }),
      session(3, 'api', { title: 'build', status: 'exited', exitCode: 2 }),
      session(4, 'web', { title: 'site' })
    ]
    termo.layout = {
      version: 1,
      projectId: 'api',
      open: ['api', 'web'],
      panes: { api: [1, 2], web: [4] },
      split: 0.5
    }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
  })

  async function open(focused: string | null = 'logs') {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
    if (focused) await inTerminal(focused)
  }
  const paneOf = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('section.pane')].find((pane) =>
      pane.getAttribute('aria-label')!.startsWith(name)
    )
  const terminalOf = (name: string) => paneOf(name)?.querySelector('textarea') ?? null
  const inTerminal = (name: string) =>
    waitFor(() => {
      expect(terminalOf(name)).toBeTruthy()
      expect(document.activeElement).toBe(terminalOf(name))
    })
  /** True if the browser, and what has the focus, may still do something with it. */
  const press = (name: keyof typeof keys, more: KeyboardEventInit = {}) => {
    const [code, key] = keys[name]
    return fireEvent.keyDown(document.activeElement!, { code, key, ctrlKey: true, shiftKey: true, ...more })
  }
  const next = () => press('tab', { shiftKey: false })
  const field = () => screen.queryByRole<HTMLInputElement>('textbox', { name: 'Nome da sessão' })
  const shownProject = () => store.getState().layout.projectId
  const typed = () => termo.called('input').map(([, data]) => data)
  const inSidebar = (name: string | RegExp) =>
    within(screen.getByRole('navigation', { name: 'Projetos e sessões' })).getByRole('button', { name })

  describe('new sessions', () => {
    it('opens each kind at once in the current project, only once while held', async () => {
      await open()
      for (const [name, kind, count] of [
        ['1', 'shell', 1],
        ['2', 'claude', 2],
        ['3', 'codex', 3]
      ] as const) {
        press(name)
        press(name, { repeat: true })
        press(name, { repeat: true })
        await inTerminal(kind)
        expect(termo.called('createSession')).toHaveLength(count)
        expect(termo.called('createSession').at(-1)).toEqual([{ projectId: 'api', kind, cols: 80, rows: 24 }])
      }
      expect(typed()).toEqual([])
    })

    it('opens from Agora, and goes to its terminal', async () => {
      await open()
      press('a')
      press('2')
      await inTerminal('claude')
      expect(store.getState().view).toBe('project')
    })

    it('says that there is no project', async () => {
      termo.projects = []
      termo.sessions = []
      await open(null)
      press('1')
      expect(screen.getByRole('status', { name: 'Avisos' }).textContent).toBe(
        'Adicione um projeto antes de abrir uma sessão.'
      )
      for (const name of ['q', 'r', 'o', 'tab', 'left', 'pagedown'] as const) press(name)
      expect(termo.called('createSession')).toEqual([])
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  describe('ending the session', () => {
    it('asks first, even with the key held down, and goes back to the terminal', async () => {
      await open()
      press('q')
      for (let times = 0; times < 5; times += 1) press('q', { repeat: true })
      press('q')
      expect(screen.getByRole('dialog').textContent).toContain('Encerrar logs?')
      expect(document.activeElement!.textContent).toBe('Cancelar')
      expect(termo.called('closeSession')).toEqual([])
      await user.keyboard('{Escape}')
      await inTerminal('logs')
      press('q')
      await user.click(screen.getByRole('button', { name: 'Encerrar' }))
      expect(termo.called('closeSession')).toEqual([[1]])
      await inTerminal('testes')
    })

    it('closes at once one that ended, but not the next with the key held down', async () => {
      termo.layout!.panes = { api: [3, 1] }
      await open('build')
      press('q')
      press('q', { repeat: true })
      await inTerminal('logs')
      press('q', { repeat: true })
      expect(termo.called('closeSession')).toEqual([[3]])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('does nothing in Agora', async () => {
      await open()
      press('a')
      const before = store.getState()
      for (const name of ['q', 'r', 'tab', 'right'] as const) expect(press(name)).toBe(false)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(field()).toBeNull()
      expect(store.getState()).toBe(before)
      expect(before.view).toBe('now')
    })
  })

  describe('renaming', () => {
    it('opens the field in the pane, and goes back to the terminal', async () => {
      await open()
      press('r')
      expect(paneOf('logs')!.contains(field())).toBe(true)
      expect([document.activeElement, field()!.value]).toEqual([field(), 'logs'])
      await user.keyboard('servidor{Enter}')
      expect(termo.called('renameSession')).toEqual([[1, 'servidor']])
      await inTerminal('servidor')
      press('r')
      await user.keyboard('outro{Escape}')
      expect(termo.called('renameSession')).toHaveLength(1)
      await inTerminal('servidor')
    })

    it('stays in the field that is open, and takes the place of the one in the side bar', async () => {
      await open()
      press('r')
      await user.keyboard('novo')
      press('r')
      expect(field()!.value).toBe('novo')
      await user.keyboard('{Escape}')
      act(() => inSidebar(/^testes/).focus())
      await user.keyboard('{F2}e2e')
      press('r')
      expect(termo.called('renameSession')).toEqual([[2, 'e2e']])
      expect(paneOf('logs')!.contains(field())).toBe(true)
      expect(document.activeElement).toBe(field())
    })

    it('opens the field of the pane in focus only, also with a single one on screen', async () => {
      await open()
      act(() => store.actions.toggleMaximized(2))
      press('r')
      expect(screen.getAllByRole('textbox', { name: 'Nome da sessão' })).toHaveLength(1)
      expect(field()!.value).toBe('testes')
      await user.keyboard('{Escape}')
      // The request was taken: a pane that comes later does not take it again.
      next()
      await inTerminal('build')
      expect(field()).toBeNull()
    })

    it('saves the name on the way to another place, and leaves the arrows to the field', async () => {
      await open()
      press('r')
      await user.keyboard('novo')
      expect(press('right')).toBe(true)
      expect(document.activeElement).toBe(field())
      next()
      expect(termo.called('renameSession')).toEqual([[1, 'novo']])
      await inTerminal('testes')
      press('r')
      press(',')
      expect(field()).toBeNull()
      await user.keyboard('{Escape}')
      await inTerminal('testes')
    })
  })

  describe('going from one to another', () => {
    it('goes around the sessions of the project, with the focus in the terminal', async () => {
      await open()
      for (const name of ['testes', 'build', 'logs']) {
        next()
        await inTerminal(name)
      }
      press('tab')
      await inTerminal('build')
      expect(typed()).toEqual([])
    })

    it('shows the next one in the place of a single pane on screen', async () => {
      await open()
      act(() => store.actions.toggleMaximized())
      for (const name of ['testes', 'build']) {
        next()
        await inTerminal(name)
        expect(paneOf(name)!.hidden).toBe(false)
        expect(document.querySelectorAll('section.pane:not([hidden])')).toHaveLength(1)
      }
    })

    it('stays in a session that is alone', async () => {
      termo.sessions = [session(1, 'api', { title: 'logs' })]
      await open()
      next()
      press('tab')
      press('o')
      press('right')
      await inTerminal('logs')
      expect(screen.getAllByRole('region')).toHaveLength(1)
    })

    it('goes back to the last session, in another project and from Agora', async () => {
      await open()
      press('pagedown')
      await inTerminal('site')
      press('o')
      await inTerminal('logs')
      press('o')
      await inTerminal('site')
      press('a')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Agora' })))
      press('o')
      await inTerminal('site')
    })

    it('goes to the pane at a side', async () => {
      await open()
      press('right')
      await inTerminal('testes')
      press('down')
      await inTerminal('testes')
      press('left')
      await inTerminal('logs')
    })

    it('goes around the projects, with the focus in what each one has', async () => {
      await open()
      press('pagedown')
      await inTerminal('site')
      press('pagedown')
      expect(shownProject()).toBe('vazio')
      const main = within(screen.getByRole('main'))
      await waitFor(() => expect(document.activeElement).toBe(main.getByRole('button', { name: 'Nova sessão' })))
      press('pagedown')
      await inTerminal('logs')
      press('pageup')
      expect(shownProject()).toBe('vazio')
    })

    it('opens Agora and goes back to the terminal', async () => {
      await open()
      press('a')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Agora' })))
      press('a')
      await inTerminal('logs')
      expect(typed()).toEqual([])
    })

    it('opens the settings, from Agora too', async () => {
      await open()
      press(',')
      expect(screen.getByRole('dialog', { name: 'Configurações' })).toBeTruthy()
      await user.keyboard('{Escape}')
      await inTerminal('logs')
      press('a')
      press(',')
      expect(screen.getByRole('dialog', { name: 'Configurações' })).toBeTruthy()
    })
  })

  describe('what they leave alone', () => {
    const all = Object.keys(keys) as (keyof typeof keys)[]

    it('does nothing behind a dialog', async () => {
      await open()
      press(',')
      const before = store.getState()
      for (const name of all) expect(press(name), name).toBe(false)
      expect(next()).toBe(false)
      expect(store.getState()).toBe(before)
      expect(termo.called('createSession')).toEqual([])
    })

    it('leaves the arrows to the field of a dialog, which selects with them', async () => {
      await open()
      press('k')
      const before = store.getState()
      expect(press('left')).toBe(true)
      expect(press('right')).toBe(true)
      expect(press('q')).toBe(false)
      expect(store.getState()).toBe(before)
    })

    it('does nothing behind a menu, which stays open', async () => {
      await open()
      await user.click(inSidebar('Nova sessão em web'))
      const item = document.activeElement
      const before = store.getState()
      for (const name of all) press(name)
      next()
      expect(document.activeElement).toBe(item)
      expect(screen.getByRole('menu')).toBeTruthy()
      expect(store.getState()).toBe(before)
      expect(termo.called('createSession')).toEqual([])
    })

    it('does not move the columns too when the focus is between them', async () => {
      await open()
      const splitter = screen.getByRole('separator', { name: 'Largura das colunas' })
      act(() => splitter.focus())
      press('right')
      expect(store.getState().layout.split).toBe(0.5)
      await inTerminal('testes')
    })

    it('sends to the program the same letters without Shift, and what AltGr and an input method type', async () => {
      await open()
      for (const [code, key] of [
        ['KeyQ', 'q'],
        ['KeyR', 'r'],
        ['KeyO', 'o'],
        ['KeyA', 'a'],
        ['KeyS', 's'],
        ['Comma', ','],
        ['IntlRo', '/']
      ] as const) {
        fireEvent.keyDown(document.activeElement!, { code, key, ctrlKey: true })
      }
      fireEvent.keyDown(document.activeElement!, { code: 'Digit1', key: '¹', modifierAltGraph: true })
      press('q', { isComposing: true })
      expect(typed()).toEqual(['q', 'r', 'o', 'a', 's', ',', '/', '¹', 'Q'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  describe('what the buttons and the search tell', () => {
    const hint = (button: HTMLElement) => [button.title, button.getAttribute('aria-keyshortcuts')]

    it('has the keys in the buttons, those of the panes only where they work', async () => {
      await open()
      expect(hint(inSidebar('Agora'))).toEqual(['Agora (Ctrl+Shift+A)', 'Control+Shift+A'])
      expect(hint(inSidebar('Nova sessão'))).toEqual(['Nova sessão (Ctrl+Shift+T)', 'Control+Shift+T'])
      expect(hint(inSidebar('Configurações'))).toEqual(['Configurações (Ctrl+Shift+,)', 'Control+Shift+,'])
      expect(hint(inSidebar('Encerrar logs'))).toEqual(['Encerrar sessão (Ctrl+Shift+Q)', 'Control+Shift+Q'])
      expect(hint(inSidebar('Encerrar testes'))).toEqual(['Encerrar sessão', null])
      const hide = (name: string) => within(paneOf(name)!).getByRole('button', { name: 'Tirar da tela' })
      expect(hint(hide('logs'))).toEqual(['Tirar da tela, sem encerrar a sessão (Ctrl+Shift+W)', 'Control+Shift+W'])
      expect(hint(hide('testes'))).toEqual(['Tirar da tela, sem encerrar a sessão', null])
      const zoom = within(paneOf('logs')!).getByRole('button', { name: 'Focar em uma: logs' })
      expect(hint(zoom)).toEqual(['Focar em uma (Ctrl+Shift+M)', 'Control+Shift+M'])
      expect(within(paneOf('logs')!).getByText('logs').title).toBe('Clique duas vezes ou Ctrl+Shift+R para renomear')
      expect(inSidebar(/^logs/).title).toContain('Clique duas vezes ou F2 para renomear')
    })

    it('has the keys of macOS there', async () => {
      termo.platform = 'darwin'
      await open()
      expect(hint(inSidebar('Encerrar logs'))).toEqual(['Encerrar sessão (Cmd+Shift+W)', 'Meta+Shift+W'])
      press('q', { ctrlKey: false, metaKey: true })
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.keyDown(document.activeElement!, { code: 'KeyW', key: 'w', metaKey: true, shiftKey: true })
      expect(screen.getByRole('dialog').textContent).toContain('Encerrar logs?')
    })

    it('shows the key of each action found, and none for the rest', async () => {
      await open()
      press('k')
      const found = screen
        .getAllByRole('option')
        .map((option) => [option.querySelector('.name')!.textContent, option.querySelector('kbd')?.textContent])
        .filter(([, key]) => key !== undefined)
      expect(found).toEqual([
        ['Abrir Agora', 'Ctrl+Shift+A'],
        ['Abrir Monitor', 'Ctrl+Shift+G'],
        ['Nova sessão: Claude Code', 'Ctrl+Shift+2'],
        ['Nova sessão: Codex', 'Ctrl+Shift+3'],
        ['Nova sessão: Terminal', 'Ctrl+Shift+1'],
        ['Atalhos do teclado', 'Ctrl+Shift+/']
      ])
    })
  })
})
