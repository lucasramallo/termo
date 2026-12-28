// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import type { PluginStates, Result } from '../../../shared/api'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, requestedItem, serviceRequest, session, withAgent } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('Agora', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()
  const MINUTE = 60_000

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function open() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
  }
  const sidebar = () => within(screen.getByRole('navigation'))
  const enter = async () => user.click(sidebar().getByRole('button', { name: /^Agora/ }))
  const page = () => screen.getByRole('region', { name: 'Agora' })
  const now = () => within(page())
  const update = (...args: Parameters<FakeTermo['update']>) => act(() => void termo.update(...args))
  const list = () => page().querySelector('.now-list')!
  /** The titles of the groups and of their rows, in order. */
  const outline = () => [...list().children].map((item) => item.getAttribute('aria-label') ?? `# ${item.textContent}`)
  const row = (name: string) => within(now().getByRole('article', { name }))
  const terminalOf = (name: string) => termoPane(name)?.querySelector('textarea')
  const termoPane = (name: string) =>
    [...document.querySelectorAll('section.pane')].find((pane) => pane.getAttribute('aria-label')!.startsWith(name))

  /** `api` is on screen with the first session; `web` has the one that waits. */
  async function openWithAgents() {
    const since = (minutes: number) => ({ since: Date.now() - minutes * MINUTE })
    termo.projects = [project('api'), project('web'), project('vazio')]
    termo.sessions = [
      session(1, 'api', { title: 'testes' }),
      session(2, 'api', { title: 'migração', kind: 'claude', ...withAgent('working', { ...since(4), detail: 'npm test' }) }),
      session(3, 'web', {
        title: 'deploy',
        kind: 'codex',
        ...withAgent('needs', { ...since(150), name: 'codex', detail: 'rm -rf build' })
      }),
      session(4, 'web', { title: 'revisão', kind: 'claude', ...withAgent('done', since(3 * 24 * 60)) }),
      session(5, 'web', { title: 'novo', kind: 'claude' })
    ]
    termo.layout = { version: 1, projectId: 'api', open: ['api'], panes: { api: [1, 2] }, split: 0.5 }
    await open()
    await waitFor(() => expect(document.activeElement).toBe(terminalOf('testes')))
  }

  it('counts a session without a known agent that asks for services among those that wait', async () => {
    await openWithAgents()
    update(3, withAgent('idle'))
    act(() => termo.setRequests([serviceRequest('r', 1, [requestedItem('api')], { agent: null })]))
    expect(sidebar().getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeTruthy()
    await enter()
    expect(page().querySelector('.headline')!.textContent).toBe('Uma sessão espera você')
    const light = now().getByRole('group', { name: 'Projetos' }).querySelector('button')!
    expect(light.querySelector('.light-sign')).toBeTruthy()
    act(() => store.actions.showNextWaiting())
    expect(store.getState()).toMatchObject({ focusedId: 1, view: 'project', toast: null })
  })

  describe('the way in and out', () => {
    it('counts in the side bar the sessions that wait', async () => {
      await openWithAgents()
      const button = () => sidebar().getByRole('button', { name: /^Agora/ })
      expect(button().getAttribute('aria-label')).toBe('Agora, 1 sessão precisa de você')
      expect(button().querySelector('.badge')!.textContent).toBe('1')
      update(2, withAgent('needs'))
      expect(button().getAttribute('aria-label')).toBe('Agora, 2 sessões precisam de você')
      update(2, withAgent('working'))
      update(3, withAgent('working'))
      expect(button().getAttribute('aria-label')).toBe('Agora')
      expect(button().querySelector('.badge')).toBeNull()
    })

    it('keeps the terminals attached, hidden and without the focus', async () => {
      await openWithAgents()
      const pane = termoPane('testes')!
      await enter()
      expect(termoPane('testes')).toBe(pane)
      expect(pane.closest('[hidden]')).toBeTruthy()
      expect(termo.called('detach')).toEqual([])
      expect(sidebar().getByRole('button', { name: /^Agora/ }).getAttribute('aria-current')).toBe('page')
      expect(sidebar().getByRole('button', { name: 'api' }).getAttribute('aria-current')).toBeNull()
      // A click on nothing does not take it back to the terminal.
      await user.click(screen.getByText('Projetos'))
      await waitFor(() => expect(document.activeElement).toBe(page()))
    })

    it('takes the focus from a terminal, if it opens without a click', async () => {
      await openWithAgents()
      act(() => store.actions.openNow())
      expect(document.activeElement).toBe(page())
    })

    it('does not let the shortcuts of the panes act on what is hidden', async () => {
      await openWithAgents()
      await enter()
      const { layout, focusedId, maximized } = store.getState()
      await user.keyboard('{Control>}{Shift>}WM{/Shift}{/Control}{Alt>}[Digit2]{/Alt}')
      expect(store.getState()).toMatchObject({ view: 'now', layout, focusedId, maximized })
      await user.keyboard('{Control>}{Shift>}T{/Shift}{/Control}')
      expect(screen.getByRole('dialog', { name: 'Nova sessão' })).toBeTruthy()
    })

    it('opens a session of another project, with the focus in its terminal', async () => {
      await openWithAgents()
      await enter()
      await user.click(row('deploy').getByRole('button', { name: 'Abrir para responder: deploy' }))
      expect(screen.queryByRole('region', { name: 'Agora' })).toBeNull()
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('web')
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('deploy')))
    })

    it('comes back to a session that was already on screen', async () => {
      await openWithAgents()
      await enter()
      await user.click(row('migração').getByRole('button', { name: 'migração' }))
      expect(termoPane('migração')!.closest('[hidden]')).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('migração')))
    })

    it('leaves by the light of a project', async () => {
      await openWithAgents()
      await enter()
      const lights = now().getByRole('group', { name: 'Projetos' })
      expect(within(lights).getAllByRole('button').map((light) => light.getAttribute('aria-label'))).toEqual([
        'api, 1 agent trabalhando',
        'web, esperando você',
        'vazio, sem agents'
      ])
      await user.click(within(lights).getByRole('button', { name: /^api/ }))
      expect(store.getState()).toMatchObject({ view: 'project', layout: { projectId: 'api' } })
      await waitFor(() => expect(document.activeElement).toBe(terminalOf('testes')))
    })
  })

  describe('the list', () => {
    it('goes by status or by project', async () => {
      await openWithAgents()
      await enter()
      expect(page().querySelector('.headline')!.textContent).toBe('Uma sessão espera você')
      expect(outline()).toEqual([
        '# Precisa de você 1',
        'deploy',
        '# Trabalhando 1',
        'migração',
        '# Pronto para revisar 1',
        'revisão',
        '# Sem status 1',
        'novo'
      ])
      const byProject = now().getByRole('button', { name: 'Por projeto' })
      await user.click(byProject)
      expect(byProject.getAttribute('aria-pressed')).toBe('true')
      expect(outline()).toEqual(['# api 1', 'migração', '# web 3', 'deploy', 'revisão', 'novo'])
    })

    it('tells what each one does and since when', async () => {
      await openWithAgents()
      await enter()
      const texts = (name: string) =>
        ['.now-project', '.now-detail', 'time'].map(
          (part) => now().getByRole('article', { name }).querySelector(part)?.textContent ?? null
        )
      expect(texts('migração')).toEqual(['api', 'npm test', '4 min'])
      expect(texts('deploy')).toEqual(['web', '', '2 h'])
      expect(texts('revisão')).toEqual(['web', '', '3 d'])
      expect(texts('novo')).toEqual(['web', '', null])
      expect(row('migração').getByRole('img').getAttribute('aria-label')).toBe('Trabalhando')
      const asked = now().getByRole('article', { name: 'deploy' })
      expect(asked.querySelector('.ask p')!.textContent).toBe('Codex espera sua resposta')
      expect(asked.querySelector('.ask code')!.textContent).toBe('rm -rf build')
      // The answer is given in the terminal.
      expect(within(asked).getAllByRole('button')).toHaveLength(2)
    })

    it('tells the time again each minute, only while it is open', async () => {
      await openWithAgents()
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
      act(() => store.actions.openNow())
      const time = () => now().getByRole('article', { name: 'migração' }).querySelector('time')!.textContent
      const before = Number.parseInt(time()!)
      act(() => void vi.advanceTimersByTime(MINUTE))
      expect(time()).toBe(`${before + 1} min`)
      act(() => store.actions.selectProject('api'))
      expect(vi.getTimerCount()).toBe(0)
    })

    it('keeps the focus in a row that goes elsewhere', async () => {
      await openWithAgents()
      await enter()
      const title = row('migração').getByRole('button', { name: 'migração' })
      title.focus()
      update(2, withAgent('done'))
      expect(outline().slice(0, 4)).toEqual(['# Precisa de você 1', 'deploy', '# Pronto para revisar 2', 'migração'])
      expect(row('migração').getByRole('button', { name: 'migração' })).toBe(title)
      expect(document.activeElement).toBe(title)
      // The button to answer goes with the request.
      row('deploy').getByRole('button', { name: /^Abrir/ }).focus()
      update(3, withAgent('working'))
      expect(document.activeElement).toBe(row('deploy').getByRole('button', { name: 'deploy' }))
      // And a row, with its session.
      await act(() => termo.closeSession(3))
      await waitFor(() => expect(document.activeElement).toBe(page()))
    })

    it('says so without agents, with what to do', async () => {
      termo.projects = [project('api')]
      termo.sessions = [session(1, 'api')]
      await open()
      await enter()
      expect(page().querySelector('.headline')!.textContent).toBe('Nenhum agent aberto.')
      expect(now().queryByRole('button', { name: 'Por estado' })).toBeNull()
      await user.click(now().getByRole('button', { name: 'Nova sessão' }))
      await user.click(screen.getByRole('button', { name: 'Abrir sessão' }))
      await waitFor(() => expect(store.getState().view).toBe('project'))
    })

    it('opens without projects', async () => {
      await open()
      await enter()
      expect(page().querySelector('.headline')!.textContent).toBe('Nenhum agent aberto.')
      termo.picked = project('api')
      await user.click(now().getByRole('button', { name: 'Adicionar projeto' }))
      expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('api')
    })
  })

  describe('the cards of the agents', () => {
    const cards = () => now().queryAllByRole('article', { name: /^Avisos do/ })
    const card = (name: string) => now().getByRole('article', { name: `Avisos do ${name}` })
    const inCard = (name: string, label: string) => within(card(name)).getByRole('button', { name: label })

    it('asks once, without holding the list', async () => {
      const reply = Promise.withResolvers<Result<PluginStates>>()
      const ask = vi.spyOn(termo, 'pluginStates').mockReturnValue(reply.promise)
      await openWithAgents()
      expect(ask).not.toHaveBeenCalled()
      await enter()
      expect(outline()).toContain('deploy')
      expect(now().getByRole('status').textContent).toBe('Verificando os avisos dos agents…')
      await act(async () => reply.resolve({ ok: true, value: { claude: 'available', codex: 'absent', 'codex-services': 'absent' } }))
      expect(now().queryByRole('status')).toBeNull()
      expect(cards()).toHaveLength(1)
      act(() => store.actions.selectProject('api'))
      await enter()
      expect(ask).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['claude', 'available', /altera a pasta ~\/\.claude\./, 'Ativar'],
      ['codex', 'available', /altera a pasta ~\/\.codex\..*aprova os avisos uma vez/, 'Ativar'],
      ['claude', 'installed', /Abra uma sessão nova do Claude Code para começar/, null],
      ['codex', 'installed', /digite \/hooks e aprove/, 'Verificar de novo'],
      ['codex', 'needs-approval', /digite \/hooks e aprove/, 'Verificar de novo'],
      ['claude', 'outdated', /versão nova.*~\/\.claude\.(?! Depois)/, 'Atualizar'],
      ['codex', 'outdated', /aprovar de novo/, 'Atualizar'],
      ['claude', 'active', null, null],
      ['codex', 'absent', null, null]
    ] as const)('shows for %s %s what is to be done', async (agent, state, text, action) => {
      termo.plugins = { claude: 'absent', codex: 'absent', [agent]: state }
      await open()
      await enter()
      expect(cards()).toHaveLength(text ? 1 : 0)
      if (!text) return
      expect(cards()[0]!.textContent).toMatch(text)
      expect(within(cards()[0]!).queryByRole('button')?.textContent ?? null).toBe(action)
    })

    it('installs, shows the next step, and goes with the first notice', async () => {
      termo.plugins = { claude: 'available', codex: 'available' }
      await open()
      await enter()
      const reply = Promise.withResolvers<void>()
      const install = termo.installPlugin.bind(termo)
      termo.installPlugin = async (agent) => {
        await reply.promise
        return install(agent)
      }
      await user.click(inCard('Claude Code', 'Ativar'))
      const busy = inCard('Claude Code', 'Ativando…')
      expect([busy.getAttribute('aria-disabled'), document.activeElement]).toEqual(['true', busy])
      await user.click(busy)
      await act(async () => reply.resolve())
      expect(termo.called('installPlugin')).toEqual([['claude']])
      expect(card('Claude Code').textContent).toContain('Abra uma sessão nova')
      expect(document.activeElement).toBe(page())
      expect(termo.called('pluginStates')).toHaveLength(2)

      await user.click(inCard('Codex', 'Ativar'))
      termo.plugins = { ...termo.plugins, codex: 'installed' }
      await user.click(inCard('Codex', 'Verificar de novo'))
      expect(card('Codex').textContent).toContain('Se já aprovou')
      const asked = termo.called('pluginStates').length
      act(() => termo.activate('claude'))
      expect(cards()).toHaveLength(1)
      act(() => termo.activate('codex'))
      expect(cards()).toHaveLength(0)
      expect(termo.called('pluginStates')).toHaveLength(asked)
    })

    it('does not lose a notice that comes while asking, nor take one for an installation', async () => {
      const reply = Promise.withResolvers<Result<PluginStates>>()
      termo.pluginStates = () => reply.promise
      await open()
      await enter()
      act(() => {
        termo.activate('claude')
        termo.activate('codex')
      })
      await act(async () => reply.resolve({ ok: true, value: { claude: 'installed', codex: 'available', 'codex-services': 'available' } }))
      expect(store.getState().plugins.states).toEqual({
        claude: 'active',
        codex: 'available',
        'codex-services': 'available'
      })
    })

    it('shows the error in the card, and tries again', async () => {
      termo.plugins = { claude: 'available', codex: 'absent' }
      termo.errors.installPlugin = 'Erro do Claude Code: sem espaço em disco'
      await open()
      await enter()
      await user.click(inCard('Claude Code', 'Ativar'))
      expect(within(card('Claude Code')).getByRole('alert').textContent).toBe('Erro do Claude Code: sem espaço em disco')
      delete termo.errors.installPlugin
      await user.click(inCard('Claude Code', 'Tentar de novo'))
      expect(within(card('Claude Code')).queryByRole('alert')).toBeNull()
      expect(card('Claude Code').textContent).toContain('Abra uma sessão nova')
    })

    it('has none for a Codex without a process of its own', async () => {
      termo.settings = { codexOwnProcess: false }
      termo.plugins = { claude: 'available', codex: 'available' }
      await open()
      await enter()
      expect(cards().map((card) => card.getAttribute('aria-label'))).toEqual(['Avisos do Claude Code'])
    })

    it('gives way to a note if the engine is from before the update', async () => {
      termo.settings = undefined
      termo.plugins = { claude: 'available', codex: 'outdated' }
      await open()
      await enter()
      expect(cards()).toHaveLength(0)
      expect(now().getByText(/^O motor em uso é de antes da atualização.*encerre as sessões/)).toBeTruthy()
      expect(now().queryByRole('button', { name: /Ativar|Atualizar/ })).toBeNull()
    })
  })

  describe('the settings', () => {
    const dialog = () => within(screen.getByRole('dialog', { name: 'Configurações' }))
    const toggle = () => dialog().getByRole<HTMLInputElement>('switch', { name: 'Usar um processo próprio para o Codex' })
    const openSettings = () => user.click(sidebar().getByRole('button', { name: 'Configurações' }))

    it('removes after a confirmation, and activates again', async () => {
      termo.plugins = { claude: 'active', codex: 'absent' }
      await open()
      await openSettings()
      expect(dialog().getByText('Ativos.')).toBeTruthy()
      await user.click(dialog().getByRole('button', { name: 'Remover: Claude Code' }))
      const confirmation = () => screen.getByRole('dialog', { name: /^Remover os avisos do Claude Code\?/ })
      expect(confirmation().textContent).toContain('~/.claude')
      await user.keyboard('{Escape}')
      expect(termo.called('removePlugin')).toEqual([])
      await user.click(dialog().getByRole('button', { name: 'Remover: Claude Code' }))
      await user.click(within(confirmation()).getByRole('button', { name: 'Remover' }))
      expect(termo.called('removePlugin')).toEqual([['claude']])
      const activate = await dialog().findByRole('button', { name: 'Ativar: Claude Code' })
      expect(document.activeElement).toBe(activate)
      expect(termo.called('pluginStates')).toHaveLength(2)
      // A session that still has the old hooks.
      act(() => termo.activate('claude'))
      expect(dialog().queryByText('Ativos.')).toBeNull()
      await user.click(activate)
      expect(termo.called('installPlugin')).toEqual([['claude']])
      expect(dialog().getByRole('button', { name: 'Remover: Claude Code' })).toBeTruthy()
    })

    it('shows why a removal failed', async () => {
      termo.plugins = { claude: 'active', codex: 'absent' }
      termo.errors.removePlugin = 'O Claude Code não respondeu em 60 segundos.'
      await open()
      await openSettings()
      await user.click(dialog().getByRole('button', { name: 'Remover: Claude Code' }))
      await user.click(screen.getAllByRole('button', { name: 'Remover' }).at(-1)!)
      expect(dialog().getByRole('alert').textContent).toBe('O Claude Code não respondeu em 60 segundos.')
      expect(dialog().getByRole('button', { name: 'Remover: Claude Code' })).toBeTruthy()
    })

    it('tells when the agents could not be asked, and asks again', async () => {
      termo.errors.pluginStates = 'Parâmetros inválidos.'
      await open()
      await openSettings()
      expect(dialog().getByRole('alert').textContent).toBe('Parâmetros inválidos.')
      delete termo.errors.pluginStates
      await user.click(dialog().getByRole('button', { name: 'Verificar de novo' }))
      expect(dialog().queryByRole('alert')).toBeNull()
    })

    it('turns the process of Codex off and on', async () => {
      termo.plugins = { claude: 'absent', codex: 'available' }
      await open()
      await openSettings()
      expect(toggle().checked).toBe(true)
      await user.click(toggle())
      expect(termo.called('setSettings')).toEqual([[{ codexOwnProcess: false }]])
      expect(toggle().checked).toBe(false)
      expect(dialog().queryByRole('button', { name: 'Ativar: Codex' })).toBeNull()
      await user.click(toggle())
      expect(termo.settings).toEqual({ codexOwnProcess: true })
      expect(dialog().getByRole('button', { name: 'Ativar: Codex' })).toBeTruthy()
    })

    it('offers the services of Codex apart from its notices', async () => {
      termo.plugins = { claude: 'absent', codex: 'active' }
      termo.settings = { codexOwnProcess: true, autoServices: true }
      termo.codexServices = 'available'
      await open()
      await openSettings()
      const row = () => dialog().getByText('Serviços pelo Codex').closest('li')!
      expect(row().textContent).toMatch(/Opcional e separado dos avisos.*sua autorização.*~\/\.codex/)
      await user.click(dialog().getByRole('button', { name: 'Ativar: Serviços pelo Codex' }))
      expect(termo.called('installPlugin')).toEqual([['codex-services']])
      expect(row().textContent).toContain('Vale para sessões novas do Codex.')
      expect(dialog().getByText('Ativos.')).toBeTruthy()

      // Without a process of its own it cannot reach Termo.
      await user.click(toggle())
      expect(row().textContent).toContain('sem efeito enquanto o processo próprio estiver desligado')
      await user.click(dialog().getByRole('button', { name: 'Remover: Serviços pelo Codex' }))
      const confirmation = screen.getByRole('dialog', { name: /^Remover os serviços pelo Codex\?.*avisos do Codex/ })
      await user.click(within(confirmation).getByRole('button', { name: 'Remover' }))
      expect(termo.called('removePlugin')).toEqual([['codex-services']])
      expect(row().textContent).toContain('Precisa do processo próprio.')
      expect(dialog().queryByRole('button', { name: /Serviços pelo Codex/ })).toBeNull()
      await user.click(toggle())
      termo.codexServices = 'outdated'
      await user.click(dialog().getByRole('button', { name: 'Verificar de novo' }))
      expect(dialog().getByRole('button', { name: 'Atualizar: Serviços pelo Codex' })).toBeTruthy()
      expect(row().textContent).toContain('sem mudar os avisos')
    })

    describe('the automatic services', () => {
      const services = () => dialog().getByRole<HTMLInputElement>('switch', { name: 'Serviços automáticos' })
      const row = () => dialog().getByText('Serviços pelo Codex').closest('li')!

      it('are off until they are turned on, and those of Codex need them', async () => {
        termo.settings = { codexOwnProcess: false, autoServices: false }
        termo.plugins = { claude: 'active', codex: 'active' }
        termo.codexServices = 'available'
        await open()
        await openSettings()
        expect(services().checked).toBe(false)
        expect(services().getAttribute('aria-describedby')).toBeTruthy()
        expect(dialog().getByText(/^Os contêineres do Docker Compose.*sempre com a sua autorização/)).toBeTruthy()
        expect(row().textContent).toContain('Precisa dos serviços automáticos e do processo próprio.')
        await user.click(toggle())
        expect(termo.settings).toEqual({ codexOwnProcess: true, autoServices: false })
        expect(row().textContent).toContain('Precisa dos serviços automáticos.')
        expect(within(row()).queryByRole('button')).toBeNull()
        await user.click(services())
        expect(termo.settings).toEqual({ codexOwnProcess: true, autoServices: true })
        await user.click(within(row()).getByRole('button', { name: 'Ativar: Serviços pelo Codex' }))
        await user.click(services())
        expect(row().textContent).toContain('sem efeito enquanto os serviços automáticos estiverem desligados')
        expect(within(row()).getByRole('button', { name: 'Remover: Serviços pelo Codex' })).toBeTruthy()
      })

      it('say why they were not turned on, under their switch', async () => {
        termo.settings = { codexOwnProcess: true, autoServices: false }
        termo.errors.setSettings = 'disco cheio'
        await open()
        await openSettings()
        await user.click(services())
        expect(services().checked).toBe(false)
        expect(dialog().getByRole('alert').closest('section')!.contains(services())).toBe(true)
      })

      it.each([
        ['available', /criar serviços, ative os avisos dele/],
        ['outdated', /criar serviços, atualize os avisos dele/]
      ] as const)('tell what is missing in Claude Code when its plugin is %s', async (state, text) => {
        termo.settings = { codexOwnProcess: true, autoServices: true }
        termo.plugins = { claude: state, codex: 'absent' }
        await open()
        await openSettings()
        expect(dialog().getByText(text)).toBeTruthy()
        await user.click(dialog().getByRole('button', { name: /^(Ativar|Atualizar): Claude Code/ }))
        expect(dialog().queryByText(text)).toBeNull()
      })

      it('say nothing of the plugin of Claude Code while they are off, as it would not be enough', async () => {
        termo.settings = { codexOwnProcess: true, autoServices: false }
        termo.plugins = { claude: 'outdated', codex: 'absent' }
        await open()
        await openSettings()
        expect(dialog().queryByText(/Para o Claude Code criar serviços/)).toBeNull()
        await user.click(services())
        expect(dialog().getByText(/criar serviços, atualize/)).toBeTruthy()
      })

      it.each([
        ['with an engine from before them', 'linux', { codexOwnProcess: true }],
        ['on Windows', 'win32', { codexOwnProcess: true, autoServices: false }]
      ] as const)('are not there %s', async (_, platform, settings) => {
        termo.platform = platform
        termo.settings = settings
        termo.codexServices = 'available'
        await open()
        await openSettings()
        expect(dialog().getAllByRole('switch')).toEqual([toggle()])
        expect(dialog().queryByText('Serviços pelo Codex')).toBeNull()
      })
    })

    it('puts the switch back when it is not saved, and says why', async () => {
      termo.errors.setSettings = 'Não foi possível salvar as configurações: disco cheio'
      await open()
      await openSettings()
      await user.click(toggle())
      expect(toggle().checked).toBe(true)
      expect(dialog().getByRole('alert').textContent).toBe('Não foi possível salvar as configurações: disco cheio')
      await user.click(dialog().getByRole('button', { name: 'Fechar' }))
      await openSettings()
      expect(dialog().queryByRole('alert')).toBeNull()
    })

    it('does not offer what an engine from before the update cannot do', async () => {
      termo.settings = undefined
      termo.plugins = { claude: 'active', codex: 'available' }
      await open()
      await openSettings()
      expect(dialog().getByText(/^O motor em uso é de antes da atualização.*encerre as sessões/)).toBeTruthy()
      expect(dialog().queryByRole('switch')).toBeNull()
      expect(dialog().queryByRole('button', { name: /^Ativar/ })).toBeNull()
      // What is installed can still go.
      await user.click(dialog().getByRole('button', { name: 'Remover: Claude Code' }))
      await user.click(screen.getAllByRole('button', { name: 'Remover' }).at(-1)!)
      expect(termo.called('removePlugin')).toEqual([['claude']])
      expect(dialog().queryByRole('button', { name: /^(Ativar|Remover)/ })).toBeNull()
    })

    it('does not update a plugin for an engine from before the update', async () => {
      termo.settings = undefined
      termo.plugins = { claude: 'outdated', codex: 'absent' }
      await open()
      await openSettings()
      expect(dialog().queryByRole('button', { name: /^Atualizar/ })).toBeNull()
      expect(dialog().getByRole('button', { name: 'Remover: Claude Code' })).toBeTruthy()
    })
  })
})
