// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import type { AgentLimits, CodexLimits, LimitWindow } from '../../../shared/api'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, projectsIn, service, serviceSession, session } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('the Monitor', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()
  const MINUTE = 60_000
  const GB = 1024 ** 3
  const now = new Date(2026, 11, 28, 15, 0).getTime()
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime()

  const window = (percentUsed: number, resetsAt: number | null = at(28, 18)): LimitWindow => ({
    minutes: 300,
    kind: 'five_hour',
    percentUsed,
    resetsAt
  })
  const week = (percentUsed: number, resetsAt: number | null): LimitWindow => ({
    minutes: 10080,
    kind: 'seven_day',
    percentUsed,
    resetsAt
  })
  const claude = (...windows: LimitWindow[]): AgentLimits => ({ agent: 'claude', windows, readAt: now })
  const codex = (...windows: LimitWindow[]): CodexLimits => ({
    status: 'read',
    limits: { agent: 'codex', windows, readAt: now }
  })

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now, shouldAdvanceTime: true })
    Element.prototype.scrollIntoView = () => {}
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
    termo.plugins = { claude: 'active', codex: 'active' }
    termo.limits = []
    termo.services = []
    termo.projects = [project('loja'), project('blog')]
    termo.sessions = [session(1, 'loja', { title: 'testes' })]
    termo.layout = { version: 1, projectId: 'loja', open: ['loja'], panes: { loja: [1] }, split: 0.5 }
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
    await waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement))
  }
  async function openMonitor() {
    await open()
    await act(async () => store.actions.openMonitor())
  }
  const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const item = () => within(screen.getByRole('navigation')).getByRole('button', { name: /^Monitor/ })
  const page = () => screen.getByRole('region', { name: 'Monitor' })
  const card = (name: string) => within(page()).getByRole('region', { name })
  const limitsOf = (name: string) => within(card('Limites dos agents')).getByRole('group', { name })
  const press = () => fireEvent.keyDown(document.activeElement!, { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true })
  const sample = (sessions: { id: number; cpu: number; memory: number; ports: number[] }[] = [], cpu = 12.4) =>
    act(() =>
      termo.emit({
        event: 'monitor.sample',
        data: { machine: { cpu, memoryUsed: 11.2 * GB, memoryTotal: 32 * GB }, sessions }
      })
    )

  describe('the way in and out', () => {
    it('opens and closes with its key, and nothing typed there reaches the terminal', async () => {
      await open()
      press()
      expect(document.activeElement).toBe(page())
      expect(item().getAttribute('aria-current')).toBe('page')
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Monitor')
      await user.keyboard('abc')
      expect(termo.called('input')).toEqual([])
      press()
      expect(screen.queryByRole('region', { name: 'Monitor' })).toBeNull()
      await waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement))
    })

    it('opens from the side bar and from the search, which then does not offer it', async () => {
      await open()
      expect(item().title).toBe('Monitor (Ctrl+Shift+G)')
      await user.click(item())
      expect(page()).toBeTruthy()
      act(() => store.actions.selectProject('loja'))
      act(() => store.actions.openSearch())
      await user.keyboard('monitor{Enter}')
      expect(document.activeElement).toBe(page())
      act(() => store.actions.openSearch())
      await user.keyboard('monitor')
      expect(screen.queryAllByRole('option')).toEqual([])
    })

    it('measures only while it is on screen, and asks Codex each time that it opens', async () => {
      await openMonitor()
      expect(termo.called('watchMonitor')).toEqual([[true]])
      act(() => store.actions.openNow())
      expect(termo.called('watchMonitor')).toEqual([[true], [false]])
      act(() => store.actions.openMonitor())
      expect(termo.called('refreshCodexLimits')).toHaveLength(2)
    })
  })

  describe('the machine', () => {
    const machine = () => card('Esta máquina').textContent

    it('has only what was measured', async () => {
      await openMonitor()
      expect(machine()).toContain('Medindo…')
      expect(machine()).not.toMatch(/\d/)
      sample()
      expect(machine()).toContain('CPU12%')
      expect(machine()).toContain('Memória11,2 de 32 GB')
    })

    it('says why there is nothing', async () => {
      termo.errors.watchMonitor = 'As medidas ainda não funcionam no Windows.'
      termo.codes.watchMonitor = 'unsupported'
      await openMonitor()
      expect(machine()).toContain('As medidas ainda não funcionam no Windows.')
      expect(machine()).not.toMatch(/\d|Medindo/)
    })

    it('says that the engine is from before', async () => {
      termo.services = undefined
      termo.limits = undefined
      termo.errors.watchMonitor = 'unknown method'
      termo.codes.watchMonitor = 'unknown_method'
      await openMonitor()
      expect(machine()).toContain('O motor em uso é de uma versão anterior')
      expect(limitsOf('Claude Code').textContent).toContain('O motor em uso é de uma versão anterior')
      expect(card('Serviços').textContent).toContain('O motor em uso é de uma versão anterior')
      // With the engine of the update, which was already asked.
      sample()
      expect(machine()).toContain('CPU12%')
    })
  })

  describe('the limits', () => {
    const rows = (name: string) =>
      within(limitsOf(name))
        .queryAllByRole('listitem')
        .map(({ textContent }) => textContent)

    it('has a bar for each window that there is', async () => {
      termo.limits = [claude(window(38), week(71.4, at(32, 9)))]
      termo.codex = codex(week(130, at(29, 9)))
      await openMonitor()
      expect(rows('Claude Code')).toEqual(['5 horas38%renova às 18:00', 'Semana71%renova sex, 09:00'])
      expect(rows('Codex')).toEqual(['Semana130%renova amanhã, 09:00'])
      const bar = within(limitsOf('Codex')).getByRole('meter', { name: 'Semana' })
      expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuetext')]).toEqual(['100', '130% usado'])
      expect(bar.querySelector('span')!.style.width).toBe('100%')
      expect(limitsOf('Claude Code').textContent).not.toContain('lido há')
    })

    it('leaves out the time that is not known', async () => {
      termo.limits = [claude(window(38, null))]
      await openMonitor()
      expect(rows('Claude Code')).toEqual(['5 horas38%'])
    })

    it('takes the old value out when the window renews, without news from anybody', async () => {
      termo.limits = [claude(window(38, now + 90_000), week(71, at(32, 9)))]
      await openMonitor()
      await later(89_000)
      expect(rows('Claude Code')).toHaveLength(2)
      await later(2000)
      expect(rows('Claude Code')).toEqual(['Semana71%renova sex, 09:00'])
    })

    it('says that all of them renewed', async () => {
      termo.limits = [claude(window(38, now + 1000))]
      termo.codex = codex(week(5, now + 1000))
      await openMonitor()
      await later(2000)
      expect(rows('Claude Code')).toEqual([])
      expect(limitsOf('Claude Code').textContent).toContain('já renovou')
      expect(limitsOf('Codex').textContent).toContain('já renovou')
      expect(limitsOf('Codex').textContent).not.toContain('%')
    })

    it('tells the age of an old value, as the time goes by', async () => {
      termo.limits = [claude(window(38))]
      await openMonitor()
      await later(9 * MINUTE)
      expect(limitsOf('Claude Code').textContent).not.toContain('lido há')
      await later(3 * MINUTE)
      expect(limitsOf('Claude Code').textContent).toContain('lido há 12 min')
      act(() => termo.emit({ event: 'limits.updated', data: { limits: [{ ...claude(window(40)), readAt: Date.now() }] } }))
      expect(limitsOf('Claude Code').textContent).not.toContain('lido há')
    })

    it.each([
      ['absent', 'não foi encontrado', false],
      ['available', 'Ative os avisos do Claude Code', true],
      ['outdated', 'Atualize os avisos do Claude Code', true],
      ['installed', 'Aparece depois da primeira resposta do Claude Code', false],
      ['active', 'Aparece depois da primeira resposta do Claude Code', false]
    ] as const)('says why there is nothing of Claude Code: %s', async (plugin, text, fixable) => {
      termo.plugins = { claude: plugin, codex: 'active' }
      await openMonitor()
      expect(limitsOf('Claude Code').textContent).toContain(text)
      const button = within(limitsOf('Claude Code')).queryByRole('button', { name: 'Abrir configurações' })
      expect(button !== null).toBe(fixable)
      if (!button) return
      await user.click(button)
      expect(screen.getByRole('dialog', { name: 'Configurações' })).toBeTruthy()
    })

    it('does not promise the limits to who may not have them', async () => {
      await openMonitor()
      expect(limitsOf('Claude Code').textContent).toMatch(/2\.1\.287.*chave de API/)
    })

    it('says that the plugins could not be checked, and checks again', async () => {
      termo.errors.pluginStates = 'Deu errado.'
      await openMonitor()
      expect(limitsOf('Claude Code').textContent).toContain('Deu errado.')
      delete termo.errors.pluginStates
      await user.click(within(limitsOf('Claude Code')).getByRole('button', { name: 'Verificar de novo' }))
      expect(limitsOf('Claude Code').textContent).toContain('Aparece depois')
    })

    it.each([
      [{ status: 'unread', limits: null }, 'active', 'Lendo os limites'],
      [{ status: 'off', limits: null }, 'absent', 'não foi encontrado'],
      [{ status: 'off', limits: null }, 'available', 'Ative os avisos do Codex'],
      [{ status: 'unavailable', limits: null }, 'active', 'O Codex não informou os limites'],
      [{ status: 'failed', limits: null }, 'active', 'Não foi possível ler os limites'],
      [codex(), 'active', 'O plano não informa limites.']
    ] as [CodexLimits, 'active' | 'absent' | 'available', string][])(
      'says why there is nothing of Codex: %j, %s',
      async (reading, plugin, text) => {
        termo.codex = reading
        termo.plugins = { claude: 'active', codex: plugin }
        await openMonitor()
        expect(limitsOf('Codex').textContent).toContain(text)
        expect(limitsOf('Codex').textContent).not.toMatch(/\d%/)
      }
    )

    it('keeps what is known of Codex when a reading fails, and says so', async () => {
      termo.codex = { ...codex(window(22)), status: 'failed' }
      await openMonitor()
      expect(rows('Codex')).toHaveLength(1)
      expect(limitsOf('Codex').textContent).toContain('A última leitura falhou')
    })

    it('says nothing of a failure when there is no login', async () => {
      termo.codex = { status: 'unavailable', limits: null }
      await openMonitor()
      expect(limitsOf('Codex').textContent).not.toContain('A última leitura falhou')
    })

    it('asks Codex every five minutes while it is open, and never after', async () => {
      termo.codex = codex(week(5, at(32, 9)))
      await openMonitor()
      const asked = () => termo.called('refreshCodexLimits').length
      expect(asked()).toBe(1)
      await later(4 * MINUTE)
      act(() => termo.readCodexLimits(codex(week(6, at(32, 9)))))
      await later(4 * MINUTE)
      expect(asked()).toBe(1)
      await later(MINUTE + 1000)
      expect(asked()).toBe(2)
      // Without an answer too.
      await later(5 * MINUTE)
      expect(asked()).toBe(3)
      act(() => store.actions.openNow())
      await later(11 * MINUTE)
      expect(asked()).toBe(3)
    })

    it('asks Codex when one of its windows renews, once, and not for one of Claude Code', async () => {
      termo.limits = [claude(window(38, now + 20_000))]
      termo.codex = codex(window(22, now + 90_000), week(5, at(32, 9)))
      await openMonitor()
      const asked = () => termo.called('refreshCodexLimits').length
      await later(80_000)
      expect(asked()).toBe(1)
      await later(12_000)
      expect(asked()).toBe(2)
      await later(2 * MINUTE)
      expect(asked()).toBe(2)
    })

    it.each([
      [{ status: 'off', limits: null }, 'O Termo pergunta de novo em alguns minutos'],
      [{ status: 'failed', limits: null }, 'O Termo tenta de novo em alguns minutos'],
      [codex(window(5, now - 1)), 'O novo valor aparece em alguns minutos']
    ] as [CodexLimits, string][])('never tells to open what is open: %j', async (reading, text) => {
      termo.codex = reading
      await openMonitor()
      expect(limitsOf('Codex').textContent).toContain(text)
      expect(limitsOf('Codex').textContent).not.toContain('abrir o Monitor')
    })

    it('says that Windows has none yet', async () => {
      termo.platform = 'win32'
      termo.plugins = { claude: 'absent', codex: 'absent' }
      termo.codex = { status: 'off', limits: null }
      await openMonitor()
      expect(limitsOf('Claude Code').textContent).toContain('ainda não funcionam no Windows')
      expect(limitsOf('Codex').textContent).toContain('ainda não funcionam no Windows')
    })
  })

  describe('the signal in the side bar', () => {
    const signal = () => item().querySelector<HTMLElement>('.badge')

    it('is of the highest limit from 80%, and is gone when it renews', async () => {
      termo.limits = [claude(window(83, now + 90_000), week(10, null))]
      await open()
      expect([signal()!.textContent, signal()!.dataset['level']]).toEqual(['83%', 'high'])
      expect(item().getAttribute('aria-label')).toBe('Monitor, limite do Claude Code em 83%')
      expect(item().title).toContain('Limite do Claude Code em 83%')
      act(() => termo.readCodexLimits(codex(window(96))))
      expect([signal()!.textContent, signal()!.dataset['level']]).toEqual(['96%', 'critical'])
      expect(item().getAttribute('aria-label')).toBe('Monitor, limite do Codex em 96%')
      act(() => termo.readCodexLimits(codex(window(3))))
      expect(signal()!.textContent).toBe('83%')
      await later(91_000)
      expect(signal()).toBeNull()
      expect(item().getAttribute('aria-label')).toBe('Monitor')
    })

    it('is not there below that', async () => {
      termo.limits = [claude(window(79))]
      await open()
      expect(signal()).toBeNull()
    })
  })

  describe('the services', () => {
    const table = () => within(card('Serviços'))
    const row = (name: string) => table().getByRole('row', { name: new RegExp(`^\\S* ?${name}`) })
    const api = service('api', 'loja')
    const site = service('site', 'blog')

    beforeEach(() => {
      termo.services = [site, api]
      termo.sessions.push(serviceSession(2, api))
    })

    it('has those of every project, with what they use', async () => {
      await openMonitor()
      expect(table().getAllByRole('columnheader').map(({ textContent }) => textContent)).toEqual([
        'Nome',
        'Projeto',
        'Porta',
        'CPU',
        'Memória',
        'Ação'
      ])
      expect(row('api').textContent).toContain('loja')
      expect(row('api').textContent).not.toMatch(/\d/)
      sample([{ id: 2, cpu: 3, memory: 84 * 1024 ** 2, ports: [3000] }])
      expect(row('api').textContent).toContain('3%')
      expect(row('api').textContent).toContain('84 MB')
      await user.click(within(row('api')).getByRole('button', { name: 'Abrir a porta 3000 de api no navegador' }))
      expect(termo.called('openLink')).toEqual([['http://localhost:3000']])
      expect(within(row('site')).getByRole('img', { name: 'Parado' })).toBeTruthy()
    })

    it('stops and starts them', async () => {
      await openMonitor()
      await user.click(within(row('api')).getByRole('button', { name: 'Parar api' }))
      expect(termo.called('stopService')).toEqual([['api']])
      await user.click(within(row('site')).getByRole('button', { name: 'Iniciar site' }))
      expect(termo.called('startService')).toHaveLength(1)
      expect(page()).toBeTruthy()
    })

    it('starts again only those that run', async () => {
      await openMonitor()
      expect(within(row('site')).queryByRole('button', { name: 'Reiniciar site' })).toBeNull()
      const restart = within(row('api')).getByRole('button', { name: 'Reiniciar api' })
      expect(restart.title).toBe('Reiniciar')
      await user.dblClick(restart)
      expect(termo.called('restartService')).toEqual([[{ id: 'api', cols: 80, rows: 24 }]])
      expect(within(row('api')).getByRole('img', { name: 'Rodando' })).toBeTruthy()
      act(() => termo.end('api', false))
      expect(within(row('api')).queryByRole('button', { name: 'Reiniciar api' })).toBeNull()
    })

    it('does not stop with the second click what the first one started', async () => {
      await openMonitor()
      await user.dblClick(within(row('site')).getByRole('button', { name: 'Iniciar site' }))
      expect([termo.called('startService').length, termo.called('stopService').length]).toEqual([1, 0])
    })

    it('opens the log in the Painel of the project', async () => {
      await openMonitor()
      await user.click(within(row('site')).getByRole('button', { name: 'site' }))
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('blog')
      expect(screen.getByRole('region', { name: 'Painel' }).textContent).toContain('Logs de site')
      expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Painel' }))
    })

    it('says that there are none', async () => {
      termo.services = []
      termo.sessions = [session(1, 'loja')]
      await openMonitor()
      expect(card('Serviços').textContent).toContain('Nenhum serviço')
      expect(table().queryByRole('table')).toBeNull()
    })

    it('has only those of the area, and tells of the others that run or failed', async () => {
      termo.projects = projectsIn({ loja: 'trabalho', blog: 'casa' })
      termo.layout = { ...termo.layout!, projectId: 'blog', area: 'casa', panes: { blog: [3] } }
      termo.sessions.push(session(3, 'blog'))
      await openMonitor()
      expect(table().queryByRole('button', { name: 'api' })).toBeNull()
      expect(row('site')).toBeTruthy()
      expect(card('Serviços').textContent).toContain('1 serviço rodando em outra área')
      act(() => termo.end('api', false))
      expect(card('Serviços').textContent).toContain('1 serviço com falha em outra área')
      await user.click(table().getByRole('button', { name: 'Ver todas' }))
      expect(row('api')).toBeTruthy()
      expect(card('Serviços').textContent).not.toContain('outra área')
      act(() => store.actions.chooseArea('casa'))
      act(() => termo.update(2, { stopped: true }))
      expect(card('Serviços').textContent).not.toContain('outra área')
    })
  })
})
