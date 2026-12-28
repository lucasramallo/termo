// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { layout } from '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import {
  container,
  containerItem,
  environment,
  FakeTermo,
  project,
  service,
  serviceItem,
  serviceSession
} from '../test-support/fake-termo'
import '../test-support/dialog'

describe('environments in the window', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()
  const place = { folder: '', port: null }
  const api = service('api', 'loja', { ...place, port: 3000 })
  const worker = service('worker', 'loja', place)
  const site = service('site', 'blog', place)
  const db = container('db', 'loja', { ports: [5432] })
  const loja = environment(
    'e',
    [containerItem('db', 'loja'), serviceItem('api', 'db'), serviceItem('site', 'api', 'db')],
    'Loja'
  )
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
    termo.services = [api, worker, site]
    termo.sessions = [serviceSession(2, api)]
    termo.containers = [db]
    termo.composed = [db, container('cache', 'blog')]
    termo.environments = [loja]
    termo.layout = { version: 1, projectId: 'loja', open: ['loja'], panes: { loja: [2] }, split: 0.5 }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
  })

  async function open() {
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
  const group = (name = 'Loja') => within(panel()).getByRole('region', { name: `Ambiente ${name}` })
  const button = (name: string | RegExp, inside: HTMLElement = group()) => within(inside).getByRole('button', { name })
  const missing = (name: string | RegExp, inside: HTMLElement = group()) =>
    expect(within(inside).queryByRole('button', { name })).toBeNull()
  const rowsOf = (inside: HTMLElement) =>
    within(inside).getAllByRole('article').map((row) => row.getAttribute('aria-label'))
  const row = (name: string) => within(group()).getByRole('article', { name })
  const progress = (...args: Parameters<FakeTermo['progress']> extends [string, ...infer Rest] ? Rest : never) =>
    act(() => termo.progress('e', ...args))
  const dialog = () => screen.getByRole('dialog')

  describe('the Painel', () => {
    it('has each one with all of its items, and the rest once, apart', async () => {
      await open()
      expect(rowsOf(group())).toEqual(['db', 'api', 'site'])
      expect(rowsOf(panel())).toEqual(['db', 'api', 'site', 'worker'])
      expect(panel().textContent).toContain('Fora de um ambiente')
      expect(row('db').textContent).toContain('Contêiner')
      expect(row('api').textContent).toMatch(/Serviço.*porta 3000.*depende de db/)
      expect(row('site').textContent).toMatch(/Serviço · blog.*depende de api, db/)
      // Each one can still be handled by itself.
      expect(button('Parar db', row('db'))).toBeTruthy()
      expect(button('Mais ações de api', row('api'))).toBeTruthy()
      act(() => store.actions.selectProject('blog'))
      await act(async () => store.actions.openPanel())
      expect(rowsOf(panel())).toEqual(['db', 'api', 'site'])
    })

    it('starts and stops all of it, by the phase and by what runs', async () => {
      termo.sessions = []
      termo.containers = [{ ...db, state: 'exited', exitCode: 0 }]
      await open()
      missing(/^Parar tudo/)
      await user.click(button('Iniciar tudo: Loja'))
      expect(termo.called('startEnvironment')).toEqual([['e']])
      expect(button('Iniciar tudo: Loja').getAttribute('aria-disabled')).toBe('true')
      progress('starting', { db: { state: 'starting', detail: 'Baixando a imagem.' }, api: { state: 'waiting' } })
      expect(group().textContent).toContain('Iniciando, 0 de 3')
      expect(document.activeElement).toBe(button('Parar tudo: Loja'))
      expect(row('db').textContent).toContain('Baixando a imagem.')
      expect(within(row('api')).getByRole('img', { name: 'Esperando' })).toBeTruthy()
      missing(/^Iniciar/, group().querySelector<HTMLElement>('.environment-header')!)
      missing(/^Mais ações do ambiente/)
      pause()
      await user.click(button('Parar tudo: Loja'))
      expect(termo.called('stopEnvironment')).toEqual([['e']])
      progress('stopping')
      expect(button('Parar tudo: Loja').getAttribute('aria-disabled')).toBe('true')
      progress('idle')
      expect(button('Iniciar tudo: Loja')).toBeTruthy()
      await waitFor(() => expect(button('Mais ações do ambiente Loja')).toBeTruthy())
    })

    it('offers to start only what is missing', async () => {
      await open()
      progress('idle', { db: { state: 'ready' }, api: { state: 'ready' } })
      expect(group().textContent).toContain('2 de 3 rodando')
      expect(button('Iniciar o que falta: Loja')).toBeTruthy()
      expect(button('Parar tudo: Loja')).toBeTruthy()
    })

    it('says why something failed, what to do, and what did not start for it', async () => {
      await open()
      const detail = 'A porta 3000 já está em uso por node (processo 123).'
      progress('idle', {
        db: { state: 'ready' },
        api: { state: 'failed', detail, code: 'port_in_use' },
        site: { state: 'blocked', detail: 'Precisa de api, que falhou.' }
      })
      const problems = within(group()).getByRole('list', { name: 'Problemas do ambiente Loja' })
      expect(within(problems).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        `api ${detail} Encerre quem usa a porta, ou mude a do serviço, e inicie de novo.`,
        'Por isso não iniciou: site.'
      ])
      expect(within(row('site')).getByRole('img', { name: 'Bloqueado' })).toBeTruthy()
      // Said once.
      expect(row('api').textContent).not.toContain(detail)
      expect(screen.getByRole('button', { name: 'Monitor, falha no ambiente Loja' })).toBeTruthy()
      progress('idle', { db: { state: 'ready' } })
      expect(screen.getByRole('button', { name: 'Monitor' })).toBeTruthy()
    })

    it('has a row for a container that does not exist yet, without what cannot be done', async () => {
      termo.containers = []
      await open()
      const buttons = within(row('db')).getAllByRole('button')
      expect(buttons.map((each) => each.getAttribute('aria-label'))).toEqual(['Mais ações de db'])
      expect(rowsOf(group())).toEqual(['db', 'api', 'site'])
    })

    it('has nothing of this with an older engine', async () => {
      termo.environments = undefined
      termo.services = [service('api', 'loja'), service('worker', 'loja')]
      await open()
      expect(rowsOf(panel())).toEqual(['api', 'worker', 'db'])
      expect(panel().textContent).not.toMatch(/ambiente/i)
    })
  })

  describe('the Monitor', () => {
    const table = () => screen.getByRole('region', { name: 'Serviços' })

    it('has each one with its items, and then the others', async () => {
      await open()
      await act(async () => store.actions.openMonitor())
      const names = within(table()).getAllByRole('rowheader').map((cell) => cell.querySelector('.service-name')?.textContent)
      expect(names.filter(Boolean)).toEqual(['db', 'api', 'site', 'worker'])
      expect(within(table()).getByRole('heading', { name: 'Loja' })).toBeTruthy()
      progress('idle', { api: { state: 'failed', detail: 'Encerrado com código 1.' } })
      expect(within(table()).getByRole('list', { name: 'Problemas do ambiente Loja' }).textContent).toContain('código 1')
      await user.click(button('Iniciar o que falta: Loja', table()))
      expect(termo.called('startEnvironment')).toEqual([['e']])
    })

    it('shows one of a container that is in no project, by its folder', async () => {
      const away = container('db', null, { folder: '/srv/away', files: ['/srv/away/compose.yaml'] })
      termo.containers = [away]
      termo.environments = [environment('e', [{ ...containerItem('db', 'x'), folder: '/srv/away', files: [] }], 'Longe')]
      await open()
      await act(async () => store.actions.openMonitor())
      expect(within(table()).getByRole('heading', { name: 'Longe' })).toBeTruthy()
      expect(within(table()).getByText('away')).toBeTruthy()
      // There is no Painel for its log.
      expect(within(table()).queryByRole('button', { name: 'db' })).toBeNull()
      expect(within(table()).getByRole('button', { name: 'Parar db' })).toBeTruthy()
    })
  })

  describe('the dialog', () => {
    const box = (name: string) => within(dialog()).getByRole('checkbox', { name }) as HTMLInputElement

    it('creates one with the keyboard, with what each one needs', async () => {
      await open()
      const opener = within(panel()).getByRole('button', { name: 'Novo ambiente' })
      await user.click(opener)
      await waitFor(() => expect(box('cache')).toBeTruthy())
      expect(document.activeElement).toBe(within(dialog()).getByRole('textbox', { name: 'Nome' }))
      await user.keyboard('Tudo{Enter}')
      expect(within(dialog()).getByRole('alert').textContent).toBe('Marque pelo menos um serviço ou contêiner.')
      for (const name of ['api', 'site', 'cache']) {
        act(() => box(name).focus())
        await user.keyboard(' ')
      }
      const needsOf = (name: string) => within(dialog()).getByRole('button', { name: new RegExp(`^Do que ${name} depende`) })
      act(() => needsOf('api').focus())
      await user.keyboard('{Enter}')
      const options = (name: string) => within(within(dialog()).getByRole('group', { name: `${name} depende de` }))
      await user.click(options('api').getByRole('checkbox', { name: 'cache' }))
      expect(needsOf('api').textContent).toBe('Depende de cache')
      // It would go around.
      await user.click(needsOf('cache'))
      expect(options('cache').queryByRole('checkbox', { name: 'api' })).toBeNull()
      expect(options('cache').getByText('api já depende de cache.')).toBeTruthy()
      await user.click(within(dialog()).getByRole('button', { name: 'Criar ambiente' }))
      const [[change]] = termo.called('setEnvironment') as [[{ name: string; items: { key: string; needs: string[] }[] }]]
      expect([change.name, change.items.map(({ key, needs }) => [key, needs])]).toEqual([
        'Tudo',
        [
          ['api', ['cache']],
          ['site', []],
          ['cache', []]
        ]
      ])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(group('Tudo')).toBeTruthy()
    })

    it('edits one as it is, without the containers if Docker does not answer', async () => {
      termo.errors.listContainers = 'O Docker não respondeu a tempo.'
      await open()
      await user.click(button('Mais ações do ambiente Loja'))
      await user.click(screen.getByRole('menuitem', { name: 'Editar' }))
      await waitFor(() => expect(dialog().textContent).toContain('O Docker não respondeu a tempo.'))
      // What it has is still there.
      expect([box('db').checked, box('api').checked, box('worker').checked]).toEqual([true, true, false])
      delete termo.errors.listContainers
      await user.click(within(dialog()).getByRole('button', { name: 'Tentar de novo' }))
      await waitFor(() => expect(box('cache')).toBeTruthy())
      await user.click(box('db'))
      await user.click(within(dialog()).getByRole('button', { name: 'Salvar' }))
      expect(termo.called('setEnvironment')).toEqual([
        [{ id: 'e', name: 'Loja', items: [serviceItem('api'), serviceItem('site', 'api')] }]
      ])
    })

    it('stays open with the reason if it was refused', async () => {
      termo.errors.setEnvironment = 'Espere o ambiente terminar de iniciar ou de parar.'
      await open()
      act(() => store.actions.openEnvironment('e'))
      await user.click(within(dialog()).getByRole('button', { name: 'Salvar' }))
      const alert = within(dialog()).getByRole('alert')
      expect(alert.textContent).toBe(termo.errors.setEnvironment)
      // Again, even if it is the same: it is told and brought into sight.
      const seen = vi.spyOn(Element.prototype, 'scrollIntoView')
      await user.click(within(dialog()).getByRole('button', { name: 'Salvar' }))
      expect(within(dialog()).getByRole('alert')).not.toBe(alert)
      expect(seen.mock.contexts).toContain(within(dialog()).getByRole('alert'))
    })

    it('finds one among many by its name, and keeps what the filter hides', async () => {
      termo.services = [...termo.services!, ...Array.from({ length: 60 }, (_, n) => service(`s${n}`, 'blog', place))]
      await open()
      act(() => store.actions.openEnvironment('e'))
      await user.type(within(dialog()).getByRole('textbox', { name: /^Filtrar/ }), 's42')
      expect(within(dialog()).getAllByRole('checkbox')).toHaveLength(1)
      await user.click(box('s42'))
      expect(dialog().textContent).toContain('O que sobe junto (4)')
      await user.click(within(dialog()).getByRole('button', { name: 'Salvar' }))
      const [[change]] = termo.called('setEnvironment') as [[{ items: { key: string }[] }]]
      expect(change.items.map(({ key }) => key)).toEqual(['api', 'site', 's42', 'db'])
    })

    it('asks before deleting one, and says what stays', async () => {
      await open()
      await user.click(button('Mais ações do ambiente Loja'))
      await user.click(screen.getByRole('menuitem', { name: 'Excluir ambiente' }))
      expect(dialog().textContent).toContain(
        'Excluir o ambiente Loja? Os serviços e os contêineres dele ficam, e o que está rodando continua rodando.'
      )
      await user.click(within(dialog()).getByRole('button', { name: 'Excluir' }))
      expect(termo.called('removeEnvironment')).toEqual([['e']])
      expect(rowsOf(panel())).toEqual(['api', 'worker', 'db'])
    })
  })

  describe('what is in one', () => {
    const more = (name: string, inside?: HTMLElement) => button(`Mais ações de ${name}`, inside)
    const saved = () => termo.called('setEnvironment').at(-1)![0] as { items: { key: string; needs: string[] }[] }

    it.each(['Painel', 'Monitor'])('can be taken out in the %s, which nothing waits for then', async (where) => {
      await open()
      if (where === 'Monitor') act(() => store.actions.openMonitor())
      const inside = where === 'Monitor' ? screen.getByRole('region', { name: 'Serviços' }) : group()
      await user.click(more('db', inside))
      expect(screen.getAllByRole('menuitem').map(({ textContent }) => textContent)).toEqual(['Remover do ambiente'])
      await user.click(screen.getByRole('menuitem', { name: 'Remover do ambiente' }))
      expect(dialog().textContent).toContain(
        'Remover db do ambiente Loja? O contêiner, se existir, continua como está. api e site deixam de esperar por ele.'
      )
      await user.click(within(dialog()).getByRole('button', { name: 'Remover' }))
      expect(saved()).toMatchObject({ id: 'e', name: 'Loja' })
      expect(saved().items.map(({ key, needs }) => [key, needs])).toEqual([['api', []], ['site', ['api']]])
      expect(termo.called('stopContainer')).toEqual([])
    })

    it('can be taken out beside the reason of its failure, if there is no container', async () => {
      termo.containers = []
      const detail = 'O contêiner de db foi criado com outros arquivos do Compose.'
      const items = [{ key: 'db', state: 'failed' as const, detail, code: 'docker_failed', container: null }]
      termo.environmentProgress = [{ id: 'e', phase: 'idle', items }]
      await open()
      await user.click(button('Remover db do ambiente Loja'))
      await user.click(within(dialog()).getByRole('button', { name: 'Remover' }))
      expect(saved().items.map(({ key }) => key)).toEqual(['api', 'site'])
    })

    it('stays while it starts, and takes the environment along if it is the last one', async () => {
      termo.environments = [environment('e', [containerItem('db', 'loja')], 'Loja')]
      termo.environmentProgress = [{ id: 'e', phase: 'starting', items: [] }]
      await open()
      expect(within(group()).queryByRole('button', { name: 'Mais ações de db' })).toBeNull()
      act(() => store.actions.requestRemoveItem('e', 'db'))
      expect(screen.queryByRole('dialog')).toBeNull()
      act(() => termo.emit({ event: 'environment.progress', data: { id: 'e', phase: 'idle', items: [] } }))
      act(() => store.actions.requestRemoveItem('e', 'db'))
      expect(dialog().textContent).toContain('Excluir o ambiente Loja?')
    })

    it('goes with a button in sight once all is stopped', async () => {
      termo.sessions = []
      termo.containers = [{ ...db, state: 'exited', exitCode: 0 }]
      await open()
      await user.click(button('Excluir o ambiente Loja'))
      await user.click(within(dialog()).getByRole('button', { name: 'Excluir' }))
      expect(termo.called('removeEnvironment')).toEqual([['e']])
    })
  })

  describe('the rest of the window', () => {
    it('says that a service and a project leave their environments', async () => {
      await open()
      act(() => store.actions.requestRemoveService('site'))
      expect(dialog().textContent).toContain('Excluir site? Ele sai do ambiente Loja.')
      expect(within(dialog()).getByRole('button', { name: 'Excluir' })).toBeTruthy()
      act(() => store.actions.dismissDialog())
      act(() => store.actions.requestRemoveService('api'))
      expect(dialog().textContent).toContain('O serviço está rodando e será parado antes. Ele sai do ambiente Loja.')
      act(() => store.actions.dismissDialog())
      act(() => store.actions.requestRemoveProject('blog'))
      expect(dialog().textContent).toContain('Eles saem do ambiente Loja.')
    })

    it('finds one in the search, with what can be done to it, and takes the person there', async () => {
      await open()
      act(() => store.actions.openNow())
      act(() => store.actions.openSearch())
      await user.keyboard('loja')
      const names = screen.getAllByRole('option').map((option) => option.textContent)
      const at = names.findIndex((name) => name!.includes('Ambiente · '))
      await user.click(screen.getAllByRole('option')[at]!)
      expect(document.activeElement).toBe(group())
      act(() => store.actions.openSearch())
      await user.keyboard('iniciar loja{Enter}')
      expect(termo.called('startEnvironment')).toEqual([['e']])
      act(() => store.actions.openSearch())
      await user.keyboard('novo ambiente{Enter}')
      expect(within(dialog()).getByRole('heading', { name: 'Novo ambiente' })).toBeTruthy()
    })

    it('has the folder and the port of a service apart, open if it has any', async () => {
      await open()
      act(() => store.actions.openService(worker.id))
      const more = () => within(dialog()).getByRole('button', { name: 'Mais opções' })
      expect(more().getAttribute('aria-expanded')).toBe('false')
      expect(within(dialog()).queryByRole('textbox', { name: 'Porta esperada' })).toBeNull()
      act(() => store.actions.dismissDialog())
      act(() => store.actions.openService(api.id))
      expect(more().getAttribute('aria-expanded')).toBe('true')
      const port = within(dialog()).getByRole('textbox', { name: 'Porta esperada' })
      await user.clear(port)
      await user.type(port, '99999{Enter}')
      expect(within(dialog()).getByRole('alert').textContent).toBe('A porta precisa ser um número de 1 a 65535.')
      await user.clear(port)
      await user.type(within(dialog()).getByRole('textbox', { name: 'Pasta no projeto' }), 'back/api{Enter}')
      expect(termo.called('updateService')).toEqual([
        [{ id: 'api', name: 'api', command: api.command, folder: 'back/api', port: null }]
      ])
    })
  })
})
