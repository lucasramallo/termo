// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeTerminal, layout, notifyResize } from '../test-support/fake-xterm'
import type { ContainerUsage } from '../../../shared/api'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { container, FakeTermo, project, projectsIn, service, serviceSession } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('containers in the window', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()
  const api = service('api', 'loja')
  const db = container('db', 'loja', { ports: [5432] })
  const stopped = { state: 'exited', exitCode: 0 } as const
  let passed = 0
  /** For the next click not to be the second of a double one. */
  const pause = () => void (passed += 2500)

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const clock = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => clock() + passed)
    Element.prototype.scrollIntoView = () => {}
    Object.assign(layout, { width: 100, height: 30 })
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true, autoServices: true }
    termo.projects = [project('loja'), project('blog')]
    termo.services = [api]
    termo.sessions = [serviceSession(2, api)]
    termo.containers = [db, container('cache', 'blog')]
    termo.layout = { version: 1, projectId: 'loja', open: ['loja'], panes: { loja: [2] }, split: 0.5 }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
    expect(FakeTerminal.live).toEqual([])
    expect(termo.outputListeners.size).toBe(0)
  })

  async function openPanel() {
    store = createStore(termo)
    store.start()
    render(
      <StrictMode>
        <App store={store} />
      </StrictMode>
    )
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
    await act(async () => store.actions.openPanel())
  }
  const panel = () => screen.getByRole('region', { name: 'Painel' })
  const row = (name: string) => within(panel()).getByRole('article', { name })
  const inRow = (name: string, label: string) => within(row(name)).getByRole('button', { name: label })
  const log = () => panel().querySelector('.log')!
  const change = (more: Parameters<FakeTermo['changeContainer']>[1]) => act(() => termo.changeContainer(db.id, more))
  const sample = (containers?: ContainerUsage[]) =>
    act(() =>
      termo.emit({
        event: 'monitor.sample',
        data: { machine: { cpu: 1, memoryUsed: 1, memoryTotal: 2 }, sessions: [], ...(containers && { containers }) }
      })
    )
  const attached = () => termo.called('attach').map(([id]) => id)

  describe('the Painel', () => {
    it('has those of its project after the services, marked as what they are', async () => {
      await openPanel()
      const names = within(panel()).getAllByRole('article').map((row) => row.getAttribute('aria-label'))
      expect(names).toEqual(['api', 'db'])
      expect(row('db').textContent).toContain('Contêiner · infra')
      expect(within(row('db')).getByRole('img', { name: 'Rodando' })).toBeTruthy()
      // Only what was created here can be edited or deleted here.
      expect(within(row('db')).queryByRole('button', { name: /Mais ações/ })).toBeNull()
      await user.click(inRow('db', 'Abrir a porta 5432 de db no navegador'))
      expect(termo.called('openLink')).toEqual([['http://localhost:5432']])
      sample([{ id: db.id, cpu: 7.2, memory: 64 * 1024 * 1024 }])
      expect(row('db').textContent).toMatch(/CPU 7%.*Memória 64 MB/)
      sample()
      expect(row('db').textContent).not.toMatch(/%|MB/)
    })

    it.each([
      [{ health: 'starting' }, 'Iniciando', 'Iniciando'],
      [{ health: 'unhealthy' }, 'Com problema', 'Com problema'],
      [{ state: 'exited', exitCode: 143 }, 'Parado', ''],
      // By whoever stopped it, or for lack of memory: Docker does not tell.
      [{ state: 'exited', exitCode: 137 }, 'Parado', 'Encerrado à força, código 137'],
      [{ state: 'exited', exitCode: 1 }, 'Falhou', 'Falhou, código 1']
    ] as const)('says how one is: %j', async (more, name, text) => {
      await openPanel()
      change(more)
      expect(within(row('db')).getByRole('img', { name })).toBeTruthy()
      expect(row('db').querySelector('.service-line')!.textContent).toMatch(new RegExp(`^${text}Contêiner · infra`))
      expect(within(row('db')).queryByRole('button', { name: /porta/ }) === null).toBe('state' in more)
    })

    it('says that there is nothing only without either of them', async () => {
      termo.services = []
      termo.sessions = []
      await openPanel()
      expect(panel().textContent).not.toContain('Nenhum serviço')
      act(() => termo.setContainers([]))
      expect(panel().textContent).toContain('Nenhum serviço neste projeto.')
    })

    it('stops one without a question, and shows it until it is done', async () => {
      let release = () => {}
      termo.held = new Promise((resolve) => (release = resolve))
      await openPanel()
      await user.dblClick(inRow('db', 'Parar db'))
      expect(termo.called('stopContainer')).toEqual([[db.id]])
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(within(row('db')).getByRole('img', { name: 'Parando' })).toBeTruthy()
      expect(inRow('db', 'Parar db').getAttribute('aria-disabled')).toBe('true')
      pause()
      // Even if it is known to have stopped before the answer.
      change(stopped)
      await user.click(inRow('db', 'Parar db'))
      expect([termo.called('stopContainer').length, termo.called('startContainer')]).toEqual([1, []])
      await act(async () => release())
      expect(within(row('db')).getByRole('img', { name: 'Parado' })).toBeTruthy()
      expect(document.activeElement).toBe(inRow('db', 'Iniciar db'))
      // Not the start that a quick click would be now.
      await user.click(inRow('db', 'Iniciar db'))
      expect(termo.called('startContainer')).toEqual([])
      pause()
      termo.held = undefined
      await user.click(inRow('db', 'Iniciar db'))
      expect(termo.called('startContainer')).toEqual([[db.id]])
      change({ state: 'running', exitCode: null })
    })

    it('restarts one with the focus kept, and tells what Docker refused', async () => {
      await openPanel()
      await user.click(inRow('db', 'Reiniciar db'))
      expect(document.activeElement).toBe(inRow('db', 'Reiniciar db'))
      termo.errors.restartContainer = 'port is already allocated'
      pause()
      await user.click(inRow('db', 'Reiniciar db'))
      expect(screen.getByRole('status', { name: 'Avisos' }).textContent).toBe('port is already allocated')
      expect(within(row('db')).getByRole('img', { name: 'Rodando' })).toBeTruthy()
    })

    it('does nothing with a key that is held down', async () => {
      await openPanel()
      inRow('db', 'Parar db').focus()
      expect(fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true })).toBe(false)
    })
  })

  describe('the log', () => {
    it('is where that of the services is, only to read, and ends when it is left', async () => {
      await openPanel()
      await user.click(inRow('db', 'db'))
      expect(inRow('db', 'db').getAttribute('aria-current')).toBe('true')
      expect(inRow('api', 'api').getAttribute('aria-current')).toBeNull()
      expect(log().textContent).toContain('Logs de db')
      await waitFor(() => expect(attached()).toContain(101))
      act(() => termo.output(101, 0, 'pronto'))
      const terminal = FakeTerminal.live.find(({ textarea }) => log().contains(textarea!))!
      expect(terminal.written).toBe('pronto')
      expect(terminal.options['disableStdin']).toBe(true)
      expect(terminal.textarea!.getAttribute('aria-label')).toBe('Logs do contêiner')
      act(() => terminal.textarea!.focus())
      await user.keyboard('x')
      expect(termo.called('input')).toEqual([])
      expect(within(log() as HTMLElement).queryByRole('button', { name: 'Abrir em Terminais' })).toBeNull()

      await user.click(inRow('api', 'api'))
      expect(termo.called('detach')).toContainEqual([101])
      expect(termo.logs).toEqual([])
      expect(log().textContent).toContain('Logs de api')
      expect(screen.getByRole('status', { name: 'Avisos' }).textContent).toBe('')
    })

    it('says that it ended with the container, and goes on when it runs again', async () => {
      await openPanel()
      await user.click(inRow('db', 'db'))
      await waitFor(() => expect(attached()).toContain(101))
      act(() => termo.endLog(101))
      change(stopped)
      expect(log().textContent).toContain('O contêiner parou, e os logs terminam aqui.')
      expect(log().querySelector('textarea')).toBeTruthy()
      let release = () => {}
      termo.held = new Promise((resolve) => (release = resolve))
      change({ state: 'running', exitCode: null })
      // What it wrote stays in sight until there is something newer.
      expect(log().querySelector('textarea')).toBeTruthy()
      await act(async () => release())
      await waitFor(() => expect(attached()).toContain(102))
      expect(log().textContent).toBe('Logs de db')
    })

    it('says why there is none, and tries again', async () => {
      termo.errors.openContainerLogs = 'O Docker não respondeu a tempo.'
      await openPanel()
      await user.click(inRow('db', 'db'))
      expect(within(log() as HTMLElement).getByRole('alert').textContent).toContain('O Docker não respondeu a tempo.')
      delete termo.errors.openContainerLogs
      await user.click(within(log() as HTMLElement).getByRole('button', { name: 'Tentar de novo' }))
      await waitFor(() => expect(attached()).toContain(101))
    })

    it('opens another one, without a message, if it is gone before a terminal attaches', async () => {
      await openPanel()
      const attach = termo.attach.bind(termo)
      vi.spyOn(termo, 'attach').mockImplementation(async (id) => {
        const answer = await attach(id)
        return id === 101 ? { ok: false, code: 'not_found', message: 'A sessão não existe mais.' } : answer
      })
      await user.click(inRow('db', 'db'))
      await waitFor(() => expect(attached()).toContain(102))
      expect(screen.getByRole('status', { name: 'Avisos' }).textContent).toBe('')
    })

    it('attaches once it is seen, if it came behind another screen', async () => {
      let release = () => {}
      termo.held = new Promise((resolve) => (release = resolve))
      await openPanel()
      await user.click(inRow('db', 'db'))
      act(() => store.actions.openNow())
      Object.assign(layout, { width: 0, height: 0 })
      await act(async () => release())
      expect(attached()).not.toContain(101)
      // Nobody came in time.
      act(() => termo.closeLog(101))
      Object.assign(layout, { width: 100, height: 30 })
      termo.held = undefined
      await act(async () => store.actions.openPanel())
      act(() => notifyResize())
      await waitFor(() => expect(attached()).toContain(102))
      expect(attached()).not.toContain(101)
    })
  })

  describe('the Monitor', () => {
    const table = () => within(screen.getByRole('region', { name: 'Serviços' }))
    const line = (name: string) => within(table().getByRole('button', { name }).closest('tr')!)
    async function openMonitor() {
      await openPanel()
      await act(async () => store.actions.openMonitor())
    }

    it('has them beside the services, with what they use and can do', async () => {
      await openMonitor()
      const names = table().getAllByRole('rowheader').map((cell) => cell.textContent)
      expect(names).toEqual(['api', 'dbContêiner', 'cacheContêiner'])
      sample([{ id: db.id, cpu: 3, memory: 84 * 1024 ** 2 }])
      const cells = line('db').getAllByRole('cell').map((cell) => cell.textContent)
      expect(cells).toEqual(['loja', '5432', 'CPU 3%', 'Memória 84 MB', 'Parar'])
      await user.click(line('db').getByRole('button', { name: 'Parar db' }))
      expect(termo.called('stopContainer')).toEqual([[db.id]])
      expect(line('db').getByRole('img', { name: 'Parando' })).toBeTruthy()
      change(stopped)
      await waitFor(() => expect(line('db').getByRole('img', { name: 'Parado' })).toBeTruthy())
      expect(line('db').queryByRole('button', { name: /porta/ })).toBeNull()
      await user.click(line('cache').getByRole('button', { name: 'cache' }))
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('blog')
      expect(log().textContent).toContain('Logs de cache')
    })

    it('has only those of the area, and counts the others', async () => {
      termo.projects = projectsIn({ loja: 'trabalho', blog: 'casa' })
      termo.layout = { ...termo.layout!, projectId: 'blog', area: 'casa', panes: {} }
      await openMonitor()
      expect(table().queryByRole('button', { name: 'db' })).toBeNull()
      expect(line('cache')).toBeTruthy()
      expect(table().getByText('2 serviços rodando em outra área')).toBeTruthy()
      change({ state: 'exited', exitCode: 1 })
      expect(table().getByText('1 serviço rodando e 1 com falha em outra área')).toBeTruthy()
    })
  })
})
