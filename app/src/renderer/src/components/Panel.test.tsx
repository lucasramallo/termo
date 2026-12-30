// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeTerminal } from '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, service, serviceSession, session, withAgent } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('services in the window', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()
  const api = service('api', 'loja')
  const web = service('web', 'loja')

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const clock = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => clock() + passed)
    Element.prototype.scrollIntoView = () => {}
    termo = new FakeTermo()
    termo.projects = [project('loja'), project('blog')]
    termo.services = [api, web]
    termo.sessions = [session(1, 'loja', { title: 'testes' }), serviceSession(2, api)]
    termo.layout = { version: 1, projectId: 'loja', open: ['loja'], panes: { loja: [1, 2] }, split: 0.5 }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
    expect(FakeTerminal.live).toEqual([])
  })

  async function open() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
    await act(async () => {})
  }
  async function openPanel() {
    await open()
    await user.click(tab('Painel'))
  }
  const tab = (name: string) => within(screen.getByRole('group', { name: 'O que ver do projeto' })).getByRole('button', { name })
  const panel = () => screen.getByRole('region', { name: 'Painel' })
  const row = (name: string) => within(panel()).getByRole('article', { name })
  const inRow = (service: string, name: string | RegExp) => within(row(service)).getByRole('button', { name })
  const dialog = () => screen.getByRole('dialog')
  const sidebar = () => within(screen.getByRole('navigation', { name: 'Projetos e sessões' }))
  /** For the next click on a service not to be the second of a double one. */
  let passed = 0
  const pause = () => void (passed += 2500)
  const toggleKey = () =>
    fireEvent.keyDown(document.activeElement!, { key: 'L', code: 'KeyL', ctrlKey: true, shiftKey: true })
  const sample = (cpu: number, ports: number[] = [], id = 2) =>
    act(() =>
      termo.emit({
        event: 'monitor.sample',
        data: {
          machine: { cpu: 1, memoryUsed: 1, memoryTotal: 2 },
          sessions: [{ id, cpu, memory: 84 * 1024 * 1024, ports }]
        }
      })
    )

  it('has nothing of services with an engine that does not know them', async () => {
    termo.services = undefined
    termo.sessions = [session(1, 'loja', { title: 'testes' })]
    await open()
    expect(screen.queryByRole('button', { name: 'Painel' })).toBeNull()
    toggleKey()
    expect(screen.queryByRole('region', { name: 'Painel' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Nova sessão' }))
    expect(within(dialog()).queryByRole('radio', { name: 'Serviço' })).toBeNull()
  })

  describe('the Painel', () => {
    it('opens and closes with its key, and nothing typed there reaches a terminal', async () => {
      await open()
      await waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement))
      toggleKey()
      expect(document.activeElement).toBe(panel())
      await user.keyboard('abc')
      expect(termo.called('input')).toEqual([])
      toggleKey()
      expect(screen.queryByRole('region', { name: 'Painel' })).toBeNull()
      await waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement))
      await user.keyboard('d')
      expect(termo.called('input')).toContainEqual([1, 'd'])
    })

    it('does nothing with the keys of the panes', async () => {
      await openPanel()
      fireEvent.keyDown(panel(), { key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true })
      fireEvent.keyDown(panel(), { key: 'Q', code: 'KeyQ', ctrlKey: true, shiftKey: true })
      expect(store.getState().layout.panes['loja']).toEqual([1, 2])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('lists the services with their state and command', async () => {
      await openPanel()
      expect(within(row('api')).getByRole('img', { name: 'Rodando' })).toBeTruthy()
      expect(within(row('web')).getByRole('img', { name: 'Parado' })).toBeTruthy()
      expect(row('web').textContent).toContain('npm run web')
      act(() => termo.end('api', false, 3))
      expect(within(row('api')).getByRole('img', { name: 'Falhou' })).toBeTruthy()
      expect(row('api').textContent).toContain('Falhou, código 3')
    })

    it('shows what is measured, and nothing for what is not', async () => {
      await openPanel()
      expect(termo.called('watchMonitor')).toEqual([[true]])
      expect(row('api').textContent).not.toMatch(/%|MB/)
      sample(12.4, [3000, 9229])
      expect(row('api').textContent).toContain('CPU 12%')
      expect(row('api').textContent).toContain('Memória 84 MB')
      expect(row('web').textContent).not.toMatch(/%|MB/)
      expect(row('api').querySelectorAll('.cpu-bars > span')).toHaveLength(1)
      await user.click(inRow('api', 'Abrir a porta 3000 de api no navegador'))
      expect(termo.called('openLink')).toEqual([['http://localhost:3000']])
      act(() => termo.end('api', true))
      expect(row('api').textContent).not.toMatch(/%|MB|porta/)
    })

    it('says how many more ports there are', async () => {
      await openPanel()
      sample(1, [1, 2, 3, 4, 5, 6])
      expect(within(row('api')).getAllByRole('button', { name: /^Abrir a porta/ })).toHaveLength(4)
      expect(within(row('api')).getByTitle('Portas 5, 6').textContent).toBe('mais 2')
    })

    it('measures only while it is on screen', async () => {
      await openPanel()
      await user.click(screen.getByRole('button', { name: /^Agora/ }))
      expect(termo.called('watchMonitor')).toEqual([[true], [false]])
      await user.click(sidebar().getByRole('button', { name: 'loja' }))
      expect(termo.called('watchMonitor').at(-1)).toEqual([true])
      await user.click(tab('Terminais'))
      expect(termo.called('watchMonitor').at(-1)).toEqual([false])
    })

    it('stops, starts and starts again, with the focus kept', async () => {
      await openPanel()
      await user.click(inRow('api', 'Parar api'))
      expect(termo.called('stopService')).toEqual([['api']])
      expect(within(row('api')).getByRole('img', { name: 'Parando' })).toBeTruthy()
      expect(inRow('api', 'Parar api').getAttribute('aria-disabled')).toBe('true')
      expect(within(row('api')).queryByRole('button', { name: 'Reiniciar api' })).toBeNull()
      await user.click(inRow('api', 'Parar api'))
      expect(termo.called('stopService')).toHaveLength(1)
      act(() => termo.end('api', true))
      expect(document.activeElement).toBe(inRow('api', 'Iniciar api'))
      pause()
      await user.keyboard('{Enter}')
      expect(termo.called('startService')).toEqual([[{ id: 'api', cols: 80, rows: 24 }]])
      expect(document.activeElement).toBe(inRow('api', 'Parar api'))
      pause()
      await user.click(inRow('api', 'Reiniciar api'))
      expect(termo.called('restartService')).toHaveLength(1)
      expect(document.activeElement).toBe(inRow('api', 'Reiniciar api'))
    })

    it('does not stop a service with the second click of the one that started it, nor the other way', async () => {
      await openPanel()
      await user.dblClick(inRow('web', 'Iniciar web'))
      expect(termo.called('startService')).toHaveLength(1)
      expect(inRow('web', 'Parar web')).toBeTruthy()
      expect(termo.called('stopService')).toEqual([])
      pause()
      termo.stopService = async (id) => {
        termo.calls.push(['stopService', id])
        termo.end(id, true)
        return { ok: true, value: undefined }
      }
      await user.dblClick(inRow('web', 'Parar web'))
      expect(termo.called('stopService')).toEqual([['web']])
      expect(termo.called('startService')).toHaveLength(1)
      pause()
      await user.click(inRow('web', 'Iniciar web'))
      expect(termo.called('startService')).toHaveLength(2)
    })

    it('does nothing with a key that is held down', async () => {
      await openPanel()
      // A browser clicks for each repetition that nobody prevents, for longer than any double click.
      const held = () => {
        pause()
        const button = document.activeElement!
        if (fireEvent.keyDown(button, { key: 'Enter', code: 'Enter', repeat: true })) fireEvent.click(button)
      }
      inRow('web', 'Iniciar web').focus()
      await user.keyboard('{Enter}')
      expect(document.activeElement).toBe(inRow('web', 'Parar web'))
      held()
      expect([termo.called('startService').length, termo.called('stopService').length]).toEqual([1, 0])
      inRow('web', 'Reiniciar web').focus()
      await user.keyboard('{Enter}')
      held()
      expect(termo.called('restartService')).toHaveLength(1)
    })

    it('stops one that is slow to start', async () => {
      await openPanel()
      termo.held = new Promise(() => {})
      await user.click(inRow('web', 'Iniciar web'))
      expect(termo.called('startService')).toHaveLength(1)
      pause()
      await user.click(inRow('web', 'Parar web'))
      expect(termo.called('stopService')).toEqual([['web']])
      await user.click(inRow('api', 'Reiniciar api'))
      pause()
      await user.click(inRow('api', 'Parar api'))
      expect(termo.called('stopService')).toEqual([['web'], ['api']])
    })

    it('says that there are none, and adds one', async () => {
      termo.services = []
      termo.sessions = []
      await openPanel()
      expect(panel().textContent).toContain('Nenhum serviço neste projeto.')
      await user.click(within(panel()).getByRole('button', { name: 'Adicionar serviço' }))
      expect(document.activeElement).toBe(within(dialog()).getByRole('textbox', { name: 'Comando do serviço' }))
      await user.keyboard('npm run dev{Enter}')
      expect(termo.called('addService')).toEqual([[{ projectId: 'loja', name: 'dev', command: 'npm run dev' }]])
      expect(row('dev')).toBeTruthy()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('edits one from its menu', async () => {
      await openPanel()
      await user.click(inRow('api', 'Mais ações de api'))
      await user.click(screen.getByRole('menuitem', { name: 'Editar' }))
      const name = within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Nome' })
      expect([document.activeElement, name.value]).toEqual([name, 'api'])
      expect(dialog().textContent).toContain('vale na próxima vez')
      await user.clear(within(dialog()).getByRole('textbox', { name: 'Comando do serviço' }))
      await user.click(within(dialog()).getByRole('button', { name: 'Salvar' }))
      expect(within(dialog()).getByRole('alert').textContent).toBe('Digite o comando do serviço.')
      await user.type(within(dialog()).getByRole('textbox', { name: 'Comando do serviço' }), 'npm start{Enter}')
      expect(termo.called('updateService')).toEqual([[{ id: 'api', name: 'api', command: 'npm start' }]])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('asks before it deletes one that runs', async () => {
      await openPanel()
      await user.click(inRow('api', 'Mais ações de api'))
      await user.click(screen.getByRole('menuitem', { name: 'Excluir' }))
      expect(dialog().textContent).toContain('Excluir api?')
      await user.click(within(dialog()).getByRole('button', { name: 'Parar e excluir' }))
      expect(termo.called('removeService')).toEqual([])
      await act(async () => termo.end('api', true))
      expect(termo.called('removeService')).toEqual([['api']])
      expect(within(panel()).queryByRole('article', { name: 'api' })).toBeNull()
    })
  })

  describe('the log', () => {
    const log = () => panel().querySelector('.log')!

    it('has the terminal of the service, only to read, which its pane is without', async () => {
      await open()
      expect(FakeTerminal.live).toHaveLength(2)
      await user.click(tab('Painel'))
      expect(FakeTerminal.live).toHaveLength(2)
      const textarea = log().querySelector('textarea')!
      expect(document.querySelectorAll('.project-panes textarea')).toHaveLength(1)
      const terminal = FakeTerminal.live.find((other) => other.textarea === textarea)!
      expect(terminal.options['disableStdin']).toBe(true)
      act(() => textarea.focus())
      await user.keyboard('x')
      expect(termo.called('input')).toEqual([])
      await user.click(tab('Terminais'))
      expect(document.querySelectorAll('.project-panes textarea')).toHaveLength(2)
    })

    it('follows the service that starts again, and keeps the log of one that stopped', async () => {
      await openPanel()
      act(() => termo.end('api', true))
      expect(log().querySelector('textarea')).toBeTruthy()
      await user.click(inRow('api', 'Iniciar api'))
      await waitFor(() => expect(termo.called('attach').at(-1)).toEqual([3]))
    })

    it('says that one never started has none', async () => {
      await openPanel()
      await user.click(inRow('web', 'web'))
      expect(inRow('web', 'web').getAttribute('aria-current')).toBe('true')
      expect(log().textContent).toContain('Logs de web')
      expect(log().textContent).toContain('quando o serviço iniciar')
      expect(log().querySelector('textarea')).toBeNull()
    })
  })

  describe('in the terminals', () => {
    const pane = (name: RegExp) => screen.getByRole('region', { name })

    it('is in the side bar with its state, and its menu does what fits', async () => {
      await open()
      const item = () => sidebar().getByRole('button', { name: /^api/ })
      expect(within(item()).getByRole('img', { name: 'Rodando' })).toBeTruthy()
      fireEvent.contextMenu(item())
      expect(screen.getAllByRole('menuitem').map(({ textContent }) => textContent)).toEqual(['Parar', 'Reiniciar', 'Editar', 'Mover para cima'])
      await user.keyboard('{Escape}')
      act(() => termo.end('api', true))
      expect(within(pane(/^api/)).queryByRole('button', { name: 'Reiniciar api' })).toBeNull()
      fireEvent.contextMenu(item())
      expect(screen.getAllByRole('menuitem').map(({ textContent }) => textContent)).toEqual(['Iniciar', 'Editar', 'Mover para cima'])
    })

    it('does only the first of two quick clicks in the bar of the pane and in the menu', async () => {
      termo.sessions = [session(1, 'loja', { title: 'testes' }), serviceSession(2, api, { status: 'exited', stopped: true })]
      await open()
      await user.dblClick(within(pane(/^api/)).getByRole('button', { name: 'Iniciar api' }))
      // It is where the other one was.
      await user.click(within(pane(/^api/)).getByRole('button', { name: 'Reiniciar api' }))
      fireEvent.contextMenu(sidebar().getByRole('button', { name: /^api/ }))
      await user.click(screen.getByRole('menuitem', { name: 'Parar' }))
      const calls = () => ['startService', 'restartService', 'stopService'].map((name) => termo.called(name as never).length)
      expect(calls()).toEqual([1, 0, 0])
      pause()
      fireEvent.contextMenu(sidebar().getByRole('button', { name: /^api/ }))
      await user.click(screen.getByRole('menuitem', { name: 'Parar' }))
      expect(calls()).toEqual([1, 0, 1])
    })

    it('keeps its pane, and the focus, when it starts again', async () => {
      await open()
      await user.click(within(pane(/^api/)).getByRole('button', { name: 'Reiniciar api' }))
      expect(store.getState().layout.panes['loja']).toEqual([1, 3])
      expect(pane(/^api/).contains(document.activeElement)).toBe(true)
    })

    it('says that closing it stops it and leaves it there', async () => {
      await open()
      act(() => store.actions.requestCloseSession(2))
      expect(dialog().textContent).toContain('continua cadastrado')
      await user.click(within(dialog()).getByRole('button', { name: 'Encerrar' }))
      expect(termo.called('closeSession')).toEqual([[2]])
      expect(store.getState().services).toHaveLength(2)
    })

    it('opens the dialog of the service in place of a new name', async () => {
      await open()
      await user.dblClick(within(pane(/^api/)).getByText('api'))
      expect(within(dialog()).getByRole('heading').textContent).toBe('Editar serviço')
    })
  })

  it('never counts as an agent', async () => {
    termo.sessions = [serviceSession(2, api), session(3, 'loja', { kind: 'claude', ...withAgent('idle') })]
    await open()
    await user.click(screen.getByRole('button', { name: /^Agora/ }))
    expect(within(screen.getByRole('region', { name: 'Agora' })).queryByText('api')).toBeNull()
  })

  it('finds services in the search, and one without a session in the Painel', async () => {
    await open()
    act(() => store.actions.openSearch())
    await user.keyboard('npm run web{Enter}')
    expect(row('web')).toBeTruthy()
    expect(document.activeElement).toBe(panel())
    act(() => store.actions.openSearch())
    await user.keyboard('api')
    const options = screen.getAllByRole('option').filter(({ textContent }) => textContent!.includes('Rodando'))
    expect(options).toHaveLength(1)
    await user.keyboard('{Enter}')
    expect(store.getState().focusedId).toBe(2)
  })
})
