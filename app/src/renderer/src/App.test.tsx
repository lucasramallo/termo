// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './test-support/fake-xterm'
import { App } from './App'
import { createStore, type Store } from './state/store'
import { FakeTermo, project, session, withAgent } from './test-support/fake-termo'
import './test-support/dialog'

describe('App', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    termo = new FakeTermo()
  })

  afterEach(() => {
    cleanup()
    store.stop()
  })

  async function open() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).not.toBe('connecting'))
  }

  /** Two projects; the first shows sessions 1 and 2, and 3 has exited. */
  async function openWithSessions() {
    termo.projects = [project('api'), project('web')]
    termo.sessions = [
      session(1, 'api', { title: 'deploy', kind: 'claude' }),
      session(2, 'api', { title: 'testes' }),
      session(3, 'api', { title: 'build', status: 'exited', exitCode: 2 })
    ]
    termo.layout = { version: 1, projectId: 'api', open: ['api'], panes: { api: [1, 2] }, split: 0.56 }
    await open()
  }

  const sidebar = () => within(screen.getByRole('navigation', { name: 'Projetos e sessões' }))
  const button = (name: string | RegExp) => screen.getByRole('button', { name })
  const inSidebar = (name: string | RegExp) => sidebar().getByRole('button', { name })
  const panes = () => screen.queryAllByRole('region').map((pane) => pane.getAttribute('aria-label'))
  const status = () => screen.getByRole('status', { name: 'Avisos' }).textContent

  describe('projects', () => {
    it('starts by asking for a folder, and adds it', async () => {
      await open()
      expect(screen.getByText('Adicione uma pasta para começar.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Nova sessão' })).toBeNull()
      termo.picked = project('api')
      await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Adicionar projeto' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'api' })).toBeTruthy()
      expect(inSidebar('api').getAttribute('aria-current')).toBe('true')
      expect(screen.getByText('Nenhuma sessão na tela. Clique em uma na lateral ou abra outra.')).toBeTruthy()
      // The button that was clicked is gone.
      const next = within(screen.getByRole('main')).getByRole('button', { name: 'Nova sessão' })
      await waitFor(() => expect(document.activeElement).toBe(next))
    })

    it('does nothing when the folder picker is cancelled', async () => {
      await open()
      await user.click(inSidebar('Adicionar projeto'))
      expect(termo.called('addProject')).toHaveLength(1)
      expect(status()).toBe('')
    })

    it('opens and folds the sessions of a project', async () => {
      await openWithSessions()
      await user.click(inSidebar('Fechar api'))
      expect(sidebar().queryByRole('button', { name: /^deploy/ })).toBeNull()
      await user.click(inSidebar('Abrir api'))
      expect(inSidebar(/^deploy/)).toBeTruthy()
    })

    it('tells apart two projects with the same folder name', async () => {
      termo.projects = [project('1', '/work/loja/api'), project('2', '/work/banco/api')]
      await open()
      expect(inSidebar('api, loja').title).toBe('/work/loja/api')
      expect(inSidebar('api, banco')).toBeTruthy()
    })

    it('removes an empty project at once', async () => {
      await openWithSessions()
      await user.click(inSidebar('Remover web'))
      expect(sidebar().queryByRole('button', { name: 'web' })).toBeNull()
    })

    it('asks before removing a project with sessions that have exited', async () => {
      await openWithSessions()
      act(() => {
        termo.update(1, { status: 'exited', exitCode: 0 })
        termo.update(2, { status: 'exited', exitCode: 0 })
      })
      await user.click(inSidebar('Remover api'))
      expect(termo.called('removeProject')).toEqual([])
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remover' }))
      expect(termo.called('removeProject')).toEqual([['api']])
      expect(sidebar().queryByRole('button', { name: 'api' })).toBeNull()
    })

    it('shows the message of the engine when sessions are running', async () => {
      await openWithSessions()
      termo.errors.removeProject = 'Encerre as sessões do projeto antes de removê-lo.'
      await user.click(inSidebar('Remover api'))
      await waitFor(() => expect(status()).toBe('Encerre as sessões do projeto antes de removê-lo.'))
    })
  })

  describe('sessions', () => {
    it('creates one of the chosen kind and project, and shows it', async () => {
      await openWithSessions()
      await user.click(inSidebar('Nova sessão'))
      const dialog = within(screen.getByRole('dialog', { name: 'Nova sessão' }))
      expect(dialog.getByRole<HTMLInputElement>('radio', { name: 'Claude Code' }).checked).toBe(true)
      await user.click(dialog.getByRole('radio', { name: 'Codex' }))
      await user.selectOptions(dialog.getByRole('combobox', { name: 'Projeto' }), 'web')
      await user.click(dialog.getByRole('button', { name: 'Abrir sessão' }))
      expect(termo.called('createSession')).toEqual([[{ projectId: 'web', kind: 'codex', cols: 80, rows: 24 }]])
      expect(await screen.findByRole('heading', { level: 1, name: 'web' })).toBeTruthy()
      expect(panes()).toEqual(['codex'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('leaves the dialog with Esc or Cancelar', async () => {
      await openWithSessions()
      for (const leave of [() => user.keyboard('{Escape}'), () => user.click(button('Cancelar'))]) {
        await user.click(inSidebar('Nova sessão'))
        await leave()
        expect(screen.queryByRole('dialog')).toBeNull()
      }
      expect(termo.called('createSession')).toEqual([])
    })

    it('turns an error of the engine into a toast', async () => {
      await openWithSessions()
      termo.errors.createSession = 'A pasta do projeto não existe mais.'
      await user.click(inSidebar('Nova sessão'))
      await user.click(button('Abrir sessão'))
      await waitFor(() => expect(status()).toBe('A pasta do projeto não existe mais.'))
    })

    it('renames with a double click', async () => {
      await openWithSessions()
      await user.dblClick(inSidebar(/^testes/))
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Nome da sessão' })
      expect(input.value).toBe('testes')
      await user.clear(input)
      await user.type(input, 'e2e{Enter}')
      expect(termo.called('renameSession')).toEqual([[2, 'e2e']])
      expect(inSidebar(/^e2e/)).toBe(document.activeElement)
      expect(panes()).toContain('e2e, painel 2 de 2')
    })

    it('renames with F2, and gives up with Esc or without a change', async () => {
      await openWithSessions()
      inSidebar(/^testes/).focus()
      await user.keyboard('{F2}outro{Escape}')
      await user.keyboard('{F2}{Enter}')
      await user.keyboard('{F2}   {Enter}')
      expect(termo.called('renameSession')).toEqual([])
      await user.keyboard('{F2}outro')
      await user.click(document.body)
      expect(termo.called('renameSession')).toEqual([[2, 'outro']])
    })

    it('renames a session outside the grid without showing it', async () => {
      await openWithSessions()
      inSidebar(/^build/).focus()
      await user.keyboard('{F2}outro')
      const input = screen.getByRole('textbox', { name: 'Nome da sessão' })
      // While an input method is composing, Enter belongs to it.
      expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true)
      expect(input.isConnected).toBe(true)
      // Prevented, or the browser would send the rest of the key to the button
      // that takes the place of the field, and click it.
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
      expect(termo.called('renameSession')).toEqual([[3, 'outro']])
      expect(panes()).toEqual(['deploy, painel 1 de 2', 'testes, painel 2 de 2'])
    })

    it('renames from the title of a pane', async () => {
      await openWithSessions()
      const pane = within(screen.getByRole('region', { name: /^deploy/ }))
      await user.dblClick(pane.getByText('deploy'))
      await user.keyboard('produção{Enter}')
      expect(termo.called('renameSession')).toEqual([[1, 'produção']])
      expect(store.getState().maximized).toBe(false)
    })

    it('asks before ending one that is running', async () => {
      await openWithSessions()
      await user.click(inSidebar('Encerrar deploy'))
      const dialog = within(screen.getByRole('dialog'))
      expect(screen.getByRole('dialog').textContent).toContain('Encerrar deploy? O processo será finalizado.')
      expect(dialog.getByRole('button', { name: 'Cancelar' })).toBe(document.activeElement)
      await user.keyboard('{Enter}')
      expect(termo.called('closeSession')).toEqual([])
      await user.click(inSidebar('Encerrar deploy'))
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Encerrar' }))
      expect(termo.called('closeSession')).toEqual([[1]])
      expect(panes()).toEqual(['testes'])
    })

    it('lists the ones that exited with their code, and closes them without asking', async () => {
      await openWithSessions()
      expect(inSidebar(/^build.*código 2/)).toBeTruthy()
      await user.click(inSidebar('Fechar build'))
      expect(termo.called('closeSession')).toEqual([[3]])
      expect(sidebar().queryByRole('button', { name: /^build/ })).toBeNull()
    })
  })

  describe('the status of the agents', () => {
    beforeEach(() => vi.spyOn(document, 'hasFocus').mockReturnValue(true))
    afterEach(() => vi.restoreAllMocks())

    const update = (...args: Parameters<FakeTermo['update']>) => act(() => void termo.update(...args))
    const names = (element: Element) =>
      [...element.querySelectorAll('[role=img]')].map((sign) => sign.getAttribute('aria-label'))
    const paths = (element: Element) => element.querySelector('.icon path')!.getAttribute('d')

    it('is part of the name of the row, for each one', async () => {
      await openWithSessions()
      for (const [status, text] of [
        ['needs', 'Precisa de você'],
        ['working', 'Trabalhando'],
        ['done', 'Pronto para revisar'],
        ['failed', 'Falhou'],
        ['idle', 'Parado']
      ] as const) {
        update(2, withAgent(status))
        expect(names(inSidebar(/^testes/))).toEqual([text])
        expect(inSidebar(/^testes/).title).toContain(`testes (${text.toLowerCase()})`)
        expect(screen.getByRole('region', { name: /^testes/ }).textContent).toContain(text)
      }
      update(2, { agent: null })
      expect(names(inSidebar(/^testes/))).toEqual([])
      // Nothing of this is announced as it happens.
      expect(inSidebar(/^testes/).closest('[aria-live], [role=status], [role=alert]')).toBeNull()
    })

    it('has a dot apart, only until the session is seen', async () => {
      await openWithSessions()
      update(1, { ...withAgent('needs'), unread: true })
      update(2, { ...withAgent('done'), unread: true })
      expect(names(inSidebar(/^deploy/))).toEqual(['Precisa de você'])
      expect(names(inSidebar(/^testes/))).toEqual(['Não lida', 'Pronto para revisar'])
      await user.click(inSidebar(/^testes/))
      expect(names(inSidebar(/^testes/))).toEqual(['Pronto para revisar'])
      expect(termo.called('seen')).toEqual([[1], [2]])
    })

    it('shows the dot in a project only while it is closed', async () => {
      await openWithSessions()
      act(() => void termo.createSession({ projectId: 'web', kind: 'claude', cols: 80, rows: 24 }))
      update(4, { ...withAgent('needs'), unread: true })
      expect(inSidebar('web, sessão não lida').querySelector('.unread-dot')).toBeTruthy()
      await user.click(inSidebar('Abrir web'))
      expect(inSidebar('web').querySelector('.unread-dot')).toBeNull()
      expect(names(inSidebar(/^claude/))).toEqual(['Não lida', 'Precisa de você'])
      await user.click(inSidebar('Fechar web'))
      update(4, { unread: false })
      expect(inSidebar('web').querySelector('.unread-dot')).toBeNull()
    })

    it('gives a terminal the icon of its agent while it runs', async () => {
      await openWithSessions()
      const pane = screen.getByRole('region', { name: /^testes/ })
      const terminal = paths(pane)
      update(2, withAgent('idle'))
      expect([paths(pane), paths(inSidebar(/^testes/))]).toEqual(Array(2).fill(paths(inSidebar(/^deploy/))))
      expect(within(pane).getByText('Claude Code')).toBeTruthy()
      update(2, { agent: null })
      expect([paths(pane), paths(inSidebar(/^testes/))]).toEqual([terminal, terminal])
    })

    it('keeps the look of one that ended, with the failure if there was one', async () => {
      await openWithSessions()
      update(3, withAgent('failed'))
      const row = inSidebar(/^build/)
      expect(names(row)).toEqual(['Falhou'])
      expect(row.textContent).toContain('código 2')
      expect(row.closest('li')!.hasAttribute('data-exited')).toBe(true)
      expect(row.title).toContain('build (falhou, encerrada, código 2)')
    })
  })

  describe('menus', () => {
    const menu = () => screen.queryByRole('menu')
    const item = (name: string) => screen.getByRole('menuitem', { name })
    const rightClick = (target: Element, at = { clientX: 0, clientY: 0 }) =>
      user.pointer({ keys: '[MouseRight]', target, coords: at })
    const field = () => screen.queryByRole('textbox', { name: 'Nome da sessão' })
    const terminalOf = (name: RegExp) => screen.getByRole('region', { name }).querySelector('textarea')

    it('gives a session a color, and takes it away', async () => {
      await openWithSessions()
      await act(async () => termo.update(2, { color: null }))
      const row = () => inSidebar(/^testes/).closest('li')!
      for (const [name, color] of [
        ['Roxo', 'purple'],
        ['Sem cor', null]
      ] as const) {
        await rightClick(inSidebar(/^testes/))
        await user.click(item('Cor…'))
        await user.click(screen.getByRole('menuitemradio', { name }))
        expect(termo.called('colorSession').at(-1)).toEqual([2, color])
        expect(row().getAttribute('data-color')).toBe(color)
      }
    })

    const order = () =>
      [...document.querySelectorAll('.sessions .session-name .name')].map(({ textContent }) => textContent)

    it('moves a session up and down, and offers only where it can go', async () => {
      await openWithSessions()
      await rightClick(inSidebar(/^deploy/))
      expect(screen.queryByRole('menuitem', { name: 'Mover para cima' })).toBeNull()
      await user.click(item('Mover para baixo'))
      expect(order()).toEqual(['testes', 'deploy', 'build'])
      await rightClick(inSidebar(/^build/))
      expect(screen.queryByRole('menuitem', { name: 'Mover para baixo' })).toBeNull()
      await user.click(item('Mover para cima'))
      expect(order()).toEqual(['testes', 'build', 'deploy'])
    })

    it('moves a session by dragging it', async () => {
      await openWithSessions()
      const row = (name: RegExp) => inSidebar(name).closest('li')!
      const dataTransfer = { setData: () => {} }
      fireEvent.dragStart(row(/^build/), { dataTransfer })
      fireEvent.dragOver(row(/^deploy/))
      expect(row(/^deploy/).dataset['drop']).toBe('before')
      fireEvent.drop(row(/^deploy/))
      expect(order()).toEqual(['build', 'deploy', 'testes'])
      expect(row(/^deploy/).dataset['drop']).toBeUndefined()
    })

    it('renames with the button of the row', async () => {
      await openWithSessions()
      await user.click(inSidebar('Renomear testes'))
      expect(document.activeElement).toBe(field())
    })

    it('renames with a right click, only the session clicked', async () => {
      await openWithSessions()
      await rightClick(inSidebar(/^testes/))
      expect(screen.getAllByRole('menuitem').map(({ textContent }) => textContent)).toEqual(['Renomear', 'Mover para cima', 'Mover para baixo'])
      await user.click(item('Renomear'))
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(field())
      await user.keyboard('e2e{Enter}')
      expect(termo.called('renameSession')).toEqual([[2, 'e2e']])
      expect(document.activeElement).toBe(inSidebar(/^e2e/))
    })

    it('opens by the row from the keyboard, and at the cursor with the mouse', async () => {
      await openWithSessions()
      const target = inSidebar(/^testes/)
      const row = target.closest('li')!
      row.getBoundingClientRect = () => ({ left: 40, top: 100, bottom: 132 }) as DOMRect
      target.focus()
      // How the browser reports Shift+F10 and the Menu key.
      fireEvent.contextMenu(target, { button: 0, clientX: 70, clientY: 116 })
      expect([menu()!.style.left, menu()!.style.top]).toEqual(['40px', '132px'])
      expect(document.activeElement).toBe(item('Renomear'))
      await user.keyboard('{Escape}')
      expect(document.activeElement).toBe(target)
      await rightClick(target, { clientX: 70, clientY: 116 })
      expect([menu()!.style.left, menu()!.style.top]).toEqual(['70px', '116px'])
    })

    it('moves to fit in the window', async () => {
      await openWithSessions()
      const size = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200)
      const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
      try {
        const { innerWidth, innerHeight } = window
        await rightClick(inSidebar(/^testes/), { clientX: innerWidth - 5, clientY: innerHeight - 5 })
        expect([menu()!.style.left, menu()!.style.top]).toEqual([`${innerWidth - 208}px`, `${innerHeight - 105}px`])
      } finally {
        size.mockRestore()
        height.mockRestore()
      }
    })

    it('creates at once in the project of the button, and shows it', async () => {
      await openWithSessions()
      const opener = inSidebar('Nova sessão em web')
      expect([opener.getAttribute('aria-haspopup'), opener.getAttribute('aria-expanded')]).toEqual(['menu', 'false'])
      await user.click(opener)
      expect(opener.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getAllByRole('menuitem').map(({ textContent }) => textContent)).toEqual([
        'Claude Code',
        'Codex',
        'Terminal'
      ])
      await user.click(item('Terminal'))
      expect(termo.called('createSession')).toEqual([[{ projectId: 'web', kind: 'shell', cols: 80, rows: 24 }]])
      expect(await screen.findByRole('heading', { level: 1, name: 'web' })).toBeTruthy()
      expect([menu(), screen.queryByRole('dialog')]).toEqual([null, null])
      await waitFor(() => expect(document.activeElement).toBe(terminalOf(/^shell/)))
    })

    it('keeps the focus on the button when the session cannot be created', async () => {
      await openWithSessions()
      termo.errors.createSession = 'A pasta do projeto não existe mais.'
      await user.click(inSidebar('Nova sessão em web'))
      await user.click(item('Codex'))
      await waitFor(() => expect(status()).toBe('A pasta do projeto não existe mais.'))
      expect(document.activeElement).toBe(inSidebar('Nova sessão em web'))
    })

    it('names the button after the full name of the project, and only when connected', async () => {
      termo.projects = [project('1', '/work/loja/api'), project('2', '/work/banco/api')]
      await open()
      await user.click(inSidebar('Nova sessão em api, banco'))
      act(() => termo.crash())
      expect(menu()).toBeNull()
      expect(sidebar().queryByRole('button', { name: /^Nova sessão em/ })).toBeNull()
      await user.click(button('Reiniciar motor'))
      await waitFor(() => expect(inSidebar('Nova sessão em api, banco')).toBeTruthy())
      expect(menu()).toBeNull()
    })

    it('goes around with the arrows, Home and End, and chooses with Enter or Space', async () => {
      await openWithSessions()
      const opener = inSidebar('Nova sessão em api')
      opener.focus()
      await user.keyboard('{Enter}')
      const focused = () => document.activeElement?.textContent
      expect(focused()).toBe('Claude Code')
      for (const [key, name] of [
        ['ArrowDown', 'Codex'],
        ['End', 'Terminal'],
        ['ArrowDown', 'Claude Code'],
        ['ArrowUp', 'Terminal'],
        ['Home', 'Claude Code']
      ]) {
        await user.keyboard(`{${key}}`)
        expect(focused()).toBe(name)
      }
      // The key that opened it, still held down.
      expect(fireEvent.keyDown(item('Claude Code'), { key: 'Enter', repeat: true })).toBe(false)
      await user.keyboard('{Enter}')
      opener.focus()
      await user.keyboard('{Enter}{ArrowDown} ')
      expect(termo.called('createSession').map(([params]) => (params as { kind: string }).kind)).toEqual([
        'claude',
        'codex'
      ])
    })

    it('closes with Tab, going on from the button', async () => {
      await openWithSessions()
      await user.click(inSidebar('Nova sessão em web'))
      await user.tab()
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(inSidebar('Remover web'))
    })

    it('closes when its button is clicked again', async () => {
      await openWithSessions()
      const opener = inSidebar('Nova sessão em web')
      await user.click(opener)
      await user.click(opener)
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(opener)
    })

    it('closes with a click outside, which still does what it does', async () => {
      await openWithSessions()
      await waitFor(() => expect(terminalOf(/^deploy/)).toBeTruthy())
      await user.click(inSidebar('Nova sessão em web'))
      await user.click(terminalOf(/^deploy/)!)
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(terminalOf(/^deploy/))
      await rightClick(inSidebar(/^testes/))
      await user.click(screen.getByText('Projetos'))
      expect(menu()).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(terminalOf(/^deploy/)))
    })

    it('has only one open, the last', async () => {
      await openWithSessions()
      await user.click(inSidebar('Nova sessão em web'))
      await rightClick(inSidebar(/^testes/))
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      await rightClick(inSidebar(/^deploy/))
      expect(screen.getAllByRole('menu')).toHaveLength(1)
      await rightClick(inSidebar(/^deploy/))
      expect(document.activeElement).toBe(item('Renomear'))
      await user.click(item('Renomear'))
      expect((field() as HTMLInputElement).value).toBe('deploy')
    })

    it('closes when the window loses the focus or changes size, or the side bar scrolls', async () => {
      await openWithSessions()
      const target = inSidebar(/^testes/)
      for (const happen of [
        () => fireEvent.blur(window),
        () => fireEvent(window, new Event('resize')),
        () => fireEvent.scroll(target.closest('.projects')!)
      ]) {
        await rightClick(target)
        // The output of a terminal scrolls it all the time.
        fireEvent.scroll(screen.getByRole('main'))
        expect(menu()).toBeTruthy()
        happen()
        expect(menu()).toBeNull()
        expect(document.activeElement).toBe(target)
      }
    })

    it('closes when its session or project is gone, and typing goes to the terminal', async () => {
      await openWithSessions()
      await waitFor(() => expect(terminalOf(/^deploy/)).toBeTruthy())
      await rightClick(inSidebar(/^testes/))
      await act(() => termo.closeSession(2))
      expect(menu()).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(terminalOf(/^deploy/)))
      await user.click(inSidebar('Nova sessão em web'))
      await act(() => termo.removeProject('web'))
      expect(menu()).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(terminalOf(/^deploy/)))
    })

    it('holds the shortcuts of the app while open', async () => {
      await openWithSessions()
      await user.click(inSidebar('Nova sessão em web'))
      await user.keyboard('{Control>}{Shift>}T{/Shift}{/Control}')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(menu()).toBeTruthy()
    })
  })

  describe('panes', () => {
    it('takes one out without ending the session', async () => {
      await openWithSessions()
      const pane = within(screen.getByRole('region', { name: /^deploy/ }))
      await user.click(pane.getByRole('button', { name: 'Tirar da tela' }))
      expect(panes()).toEqual(['testes'])
      expect(termo.called('closeSession')).toEqual([])
      await user.click(inSidebar(/^deploy/))
      expect(panes()).toEqual(['testes, painel 1 de 2', 'deploy, painel 2 de 2'])
    })

    it('changes places by dragging the bar', async () => {
      await openWithSessions()
      const [first, second] = screen.getAllByRole('region') as [HTMLElement, HTMLElement]
      // Something else dragged over a pane is not taken.
      expect(fireEvent.dragOver(second)).toBe(true)
      const setData = vi.fn()
      fireEvent.dragStart(first.querySelector('.pane-bar')!, { dataTransfer: { setData } })
      expect(setData).toHaveBeenCalledWith('application/x-termo-pane', '1')
      expect(fireEvent.dragOver(second)).toBe(false)
      fireEvent.drop(second)
      expect(panes()).toEqual(['testes, painel 1 de 2', 'deploy, painel 2 de 2'])
      expect(termo.called('closeSession')).toEqual([])
    })

    it('changes places by keyboard, keeping the same elements', async () => {
      await openWithSessions()
      const pane = screen.getByRole('region', { name: /^deploy/ })
      const move = within(pane).getByRole('button', { name: 'Trocar de lugar com testes' })
      move.focus()
      await user.keyboard('{Enter}')
      expect(panes()).toEqual(['testes, painel 1 de 2', 'deploy, painel 2 de 2'])
      expect(screen.getByRole('region', { name: /^deploy/ })).toBe(pane)
      expect(document.activeElement).toBe(move)
    })

    it('shows only one and goes back, keeping the others mounted', async () => {
      await openWithSessions()
      const other = screen.getByRole('region', { name: /^testes/ })
      await user.click(button('Focar em uma'))
      expect(panes()).toEqual(['deploy, painel 1 de 2'])
      expect(other.isConnected).toBe(true)
      expect(screen.queryByRole('separator')).toBeNull()
      await user.click(button('Voltar à grade'))
      expect(screen.getByRole('region', { name: /^testes/ })).toBe(other)
    })

    it('resizes the columns with the arrows', async () => {
      await openWithSessions()
      const splitter = screen.getByRole('separator', { name: 'Largura das colunas' })
      splitter.focus()
      await user.keyboard('{ArrowRight}')
      expect(splitter.getAttribute('aria-valuenow')).toBe('59')
      await user.keyboard('{ArrowLeft}{ArrowLeft}')
      expect(splitter.getAttribute('aria-valuenow')).toBe('53')
    })
  })

  describe('update', () => {
    const notice = () => screen.queryByRole('group', { name: 'Atualização' })

    it('shows the notice only while there is something to do', async () => {
      await openWithSessions()
      expect(notice()).toBeNull()
      act(() => termo.setUpdate(true))
      expect(notice()!.textContent).toBe('Nova versão instaladaReiniciar para atualizar')
      act(() => termo.setUpdate(true, 'A versão nova não funcionou.'))
      expect(within(notice()!).getByRole('alert').textContent).toBe('A versão nova não funcionou.')
      act(() => termo.setUpdate(false))
      expect(notice()).toBeNull()
    })

    it('updates with one click, and gives the focus to the terminal', async () => {
      await openWithSessions()
      act(() => termo.setUpdate(true))
      await user.click(button('Reiniciar para atualizar'))
      expect(termo.called('updateApp')).toEqual([[false]])
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement)
    })

    it('says that it is under way, with the panes still there', async () => {
      await openWithSessions()
      const shown = panes()
      act(() => termo.setStatus('updating'))
      expect((within(notice()!).getByRole('button', { name: 'Atualizando…' }) as HTMLButtonElement).disabled).toBe(true)
      expect(panes()).toEqual(shown)
      expect(screen.queryByRole('alert')).toBeNull()
      act(() => termo.setStatus('connected'))
      expect(notice()).toBeNull()
      expect(panes()).toEqual(shown)
    })

    it('asks before it ends sessions, with the focus on giving up', async () => {
      await openWithSessions()
      termo.errors.updateApp = 'x'
      termo.codes.updateApp = 'sessions_running'
      act(() => termo.setUpdate(true))
      await user.click(button('Reiniciar para atualizar'))
      const dialog = await screen.findByRole('dialog')
      expect(dialog.textContent).toContain('Atualizar encerra 2 sessões em andamento. Elas não podem ser recuperadas.')
      expect(document.activeElement?.textContent).toBe('Cancelar')
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }))
      expect(termo.called('updateApp')).toEqual([[false]])

      act(() => void termo.update(1, { status: 'exited', exitCode: 0 }))
      await user.click(button('Reiniciar para atualizar'))
      expect((await screen.findByRole('dialog')).textContent).toContain('encerra 1 sessão em andamento. Ela não')
      delete termo.errors.updateApp
      await user.click(button('Encerrar e atualizar'))
      expect(termo.called('updateApp')).toEqual([[false], [false], [true]])
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  describe('connection', () => {
    it('says that the engine stopped, and restarts it', async () => {
      await openWithSessions()
      act(() => termo.crash())
      expect(screen.getByRole('alert').textContent).toContain('O motor parou. As sessões abertas foram perdidas.')
      expect(panes()).toEqual([])
      await user.click(button('Reiniciar motor'))
      expect(termo.called('restartDaemon')).toHaveLength(1)
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(inSidebar('Nova sessão')).toBeTruthy()
    })

    it('does not say that the sessions are gone when the engine does not answer after an update', async () => {
      await openWithSessions()
      act(() => termo.setStatus('updating'))
      act(() => termo.crash())
      const text = 'O motor não respondeu depois da atualização. Se ele ainda estiver rodando, as sessões voltam ao conectar.'
      expect(screen.getByRole('alert').textContent).toContain(text)
      expect(screen.getByRole('alert').textContent).not.toContain('perdidas')
      // A try that fails does not make it another loss.
      act(() => termo.setStatus('connecting'))
      act(() => termo.crash())
      expect(screen.getByRole('alert').textContent).toContain(text)
      await user.click(button('Conectar de novo'))
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      act(() => termo.crash())
      expect(screen.getByRole('alert').textContent).toContain('foram perdidas')
    })

    it('explains a first connection that failed, and tries again', async () => {
      termo.errors.state = 'Não foi possível iniciar o motor (/x).'
      await open()
      expect(screen.getByRole('alert').textContent).toContain('Não foi possível iniciar o motor (/x).')
      expect(screen.queryByText('Adicione uma pasta para começar.')).toBeNull()
      delete termo.errors.state
      await user.click(button('Tentar de novo'))
      expect(await screen.findByText('Adicione uma pasta para começar.')).toBeTruthy()
    })

    it('does not show the empty state while connecting', () => {
      termo.state = () => new Promise(() => {})
      store = createStore(termo)
      store.start()
      render(<App store={store} />)
      expect(screen.getByText('Conectando ao motor…')).toBeTruthy()
      expect(screen.queryByText('Adicione uma pasta para começar.')).toBeNull()
    })
  })
})
