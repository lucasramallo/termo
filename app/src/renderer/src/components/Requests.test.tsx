// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { layout } from '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import {
  containerItem,
  environment,
  FakeTermo,
  project,
  requestedItem,
  service,
  serviceItem,
  serviceRequest,
  session,
  withAgent
} from '../test-support/fake-termo'
import '../test-support/dialog'

describe('what an agent asks to start', () => {
  let termo: FakeTermo
  let store: Store
  const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  const dialog = () => screen.getByRole('dialog', { name: 'Autorizar serviços' })
  const noDialog = () => expect(screen.queryByRole('dialog')).toBeNull()
  const button = (name: string) => within(dialog()).getByRole('button', { name })
  const item = (name: string) => within(dialog()).getByRole('article', { name })
  const command = 'cd  back &&\t make   dev --flag="a  b"   '
  const items = [
    requestedItem('db', { type: 'container', command: null, folder: '/work/loja/infra', files: ['/work/loja/infra/dev.yaml'] }),
    requestedItem('api', { command, folder: '/work/loja/back', port: 3000, needs: ['db'] }),
    requestedItem('worker', {
      change: 'changed',
      restarts: true,
      command: 'npm run worker -- --all',
      previous: { command: 'npm run worker', folder: '/work/loja', port: 4000, files: [], needs: [] }
    }),
    requestedItem('web', { change: 'same' })
  ]
  const request = serviceRequest('r', 1, items, {
    environment: 'Loja',
    environmentChange: 'changed',
    others: [
      requestedItem('cron', { change: 'same', command: 'node cron.js', folder: '/work/loja/jobs' }),
      requestedItem('cache', { type: 'container', change: 'same', command: null })
    ],
    newProjects: ['/work/novo']
  })

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Element.prototype.scrollIntoView = () => {}
    Object.assign(layout, { width: 100, height: 30 })
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true, autoServices: true }
    termo.projects = [project('loja'), project('blog')]
    termo.services = [service('cron', 'loja', { folder: 'jobs', command: 'node cron.js' })]
    termo.containers = []
    termo.environments = [environment('e', [serviceItem('cron'), containerItem('cache', 'loja')], 'Loja')]
    termo.requests = []
    termo.detected = []
    termo.sessions = [
      session(1, 'loja', { title: 'claude', ...withAgent('needs', { detail: 'Autorizar serviços' }) }),
      session(2, 'blog', { title: 'outra' })
    ]
    termo.layout = { version: 1, projectId: 'loja', open: ['loja'], panes: { loja: [1], blog: [2] }, split: 0.5 }
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await wait()
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  const open = async (asked = request) => {
    act(() => termo.setRequests([asked]))
    act(() => store.actions.openRequest(asked.id))
    await wait()
  }

  describe('is announced', () => {
    it('over its terminal, without taking the focus from what is being typed', async () => {
      const typing = screen.getByRole('region', { name: 'claude' }).querySelector('textarea')!
      typing.focus()
      act(() => termo.setRequests([request]))
      noDialog()
      expect(document.activeElement).toBe(typing)
      const pane = within(screen.getByRole('region', { name: 'claude' }))
      expect(pane.getByText('Claude Code pede para iniciar 3 serviços e 1 contêiner')).toBeTruthy()
      fireEvent.click(pane.getByRole('button', { name: 'Ver pedido de claude' }))
      expect(dialog()).toBeTruthy()
    })

    it('in a notice, which opens it over whatever is on screen', async () => {
      act(() => store.actions.selectProject('blog'))
      act(() => termo.setRequests([request]))
      act(() => {
        termo.update(1, { unread: true })
        termo.emit({ event: 'session.attention', data: { id: 1, status: 'needs' } })
      })
      const notice = within(screen.getByRole('list', { name: 'Notificações' })).getByRole('button', { name: /Autorizar serviços/ })
      expect(notice.title).toBe('Ver o pedido')
      fireEvent.click(notice)
      expect(dialog()).toBeTruthy()
      expect(store.getState().layout.projectId).toBe('blog')
    })

    it('in Agora, with what it is for', async () => {
      act(() => store.actions.openNow())
      act(() => termo.setRequests([request]))
      const row = within(screen.getByRole('article', { name: 'claude' }))
      expect(row.getByText('Claude Code pede para iniciar 3 serviços e 1 contêiner')).toBeTruthy()
      expect(row.getByText('db, api, worker e web')).toBeTruthy()
      expect(row.queryByRole('button', { name: /^Abrir para responder/ })).toBeNull()
      fireEvent.click(row.getByRole('button', { name: 'Ver pedido de claude' }))
      expect(dialog()).toBeTruthy()
    })

    it('also if there is no agent to call for the person', async () => {
      act(() => termo.setRequests([serviceRequest('s', 2, [requestedItem('x')], { agent: null })]))
      const row = screen.getByRole('navigation')
      fireEvent.click(within(row).getByRole('button', { name: 'Abrir blog' }))
      expect(within(row).getByRole('button', { name: /^outra ?Precisa de você/ })).toBeTruthy()
      act(() => store.actions.openNow())
      expect(screen.getByText('outra pede para iniciar 1 serviço')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Ver pedido de outra' }))
      expect(dialog().textContent).toContain('Pedido de um programa no terminal')
    })

    it('in the search', async () => {
      act(() => termo.setRequests([request]))
      act(() => store.actions.openSearch())
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pedido claude' } })
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
      expect(dialog()).toBeTruthy()
    })
  })

  describe('is shown', () => {
    it('with who asks, for where, and what is new', async () => {
      await open()
      const text = dialog().textContent
      expect(text).toContain('Claude Code · claude · loja')
      expect(text).toContain('3 serviços e 1 contêiner no ambiente Loja, que muda.')
      expect(within(dialog()).getByRole('list', { name: 'Pastas que viram projetos no Termo' }).textContent).toBe('/work/novo')
      expect(text).toContain('make dev')
      expect(text).toContain('rodam o que o arquivo disser na hora de iniciar')
    })

    it('with every command whole, as it is, and only as text', async () => {
      const evil = '<img src=x onerror=alert(1)>  "\u05d0\u05d1" ' + 'x'.repeat(900)
      const api = { ...items[1]!, command: evil }
      await open({ ...request, items: [api, items[1]!] })
      const shown = within(dialog()).getAllByRole('article', { name: 'api' }).map((each) => each.querySelector('.request-command')!)
      expect(shown.map((code) => code.textContent)).toEqual([evil, command])
      expect(dialog().querySelector('img')).toBeNull()
      for (const code of shown) expect(code.className).toContain('verbatim')
    })

    it('with the place, the files, the order and what changed of each one', async () => {
      await open()
      expect(item('db').textContent).toContain('/work/loja/infra/dev.yaml')
      expect(item('db').textContent).toContain('Contêiner')
      expect(item('api').textContent).toMatch(/Novo.*\/work\/loja\/back.*3000.*db/)
      const worker = item('worker').textContent!
      expect(worker).toContain('Reinicia')
      expect(worker).toMatch(/npm run worker -- --all.*Antes.*npm run worker/)
      expect(worker).toMatch(/Porta.*Nenhuma.*Antes.*4000/)
      // The folder is the same.
      expect(worker.match(/Antes/g)).toHaveLength(2)
      for (const code of item('worker').querySelectorAll('code')) expect(code.className).toContain('verbatim')
    })

    it('says which files of Compose it uses when none are given', async () => {
      await open({ ...request, items: [{ ...items[0]!, files: [] }] })
      expect(item('db').textContent).toContain('Os que o Compose lê sozinho nesta pasta')
    })

    it('with what does not change apart, and what else the environment starts', async () => {
      await open()
      const headings = within(dialog()).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)
      expect(headings).toEqual([
        'Pastas que viram projetos no Termo',
        'Já cadastrados, sem mudança',
        'Também iniciam, por já estarem no ambiente'
      ])
      expect(item('web').textContent).toContain('npm run web')
      expect(item('cron').textContent).toMatch(/node cron\.js.*\/work\/loja\/jobs/)
      expect(item('cache').textContent).toContain('/work/loja')
    })
  })

  it('shows what else starts as the engine tells it', async () => {
    const others = [requestedItem('cron', { change: 'same', command: 'make OTHER', port: 9000 })]
    await open({ ...request, others })
    expect(item('cron').textContent).toMatch(/make OTHER.*9000/)
    act(() => termo.setRequests([{ ...request, revision: 'two', others: [{ ...others[0]!, command: 'make THIRD' }] }]))
    expect(item('cron').textContent).toContain('make THIRD')
    expect(within(dialog()).getByRole('status').textContent).toContain('O pedido mudou')
    act(() => termo.setRequests([{ ...request, revision: 'three', others: [] }]))
    expect(within(dialog()).queryByRole('heading', { name: /Também iniciam/ })).toBeNull()
  })

  it('shows what one waited for before', async () => {
    const previous = { command: 'npm run api', folder: '/work/loja', port: null, files: [] }
    const changed = (needs: string[], before: string[]) =>
      requestedItem('api', { change: 'changed', needs, previous: { ...previous, needs: before } })
    await open({ ...request, items: [changed(['db', 'fila'], ['db'])] })
    expect(item('api').textContent).toMatch(/Espera por ?db, fila ?Antes ?db/)
    expect(item('api').textContent!.match(/Antes/g)).toHaveLength(1)
    act(() => termo.setRequests([{ ...request, items: [changed([], ['db'])] }]))
    expect(item('api').textContent).toMatch(/Espera por ?Nada ?Antes ?db/)
    act(() => termo.setRequests([{ ...request, items: [changed(['db'], [])] }]))
    expect(item('api').textContent).toMatch(/Espera por ?db ?Antes ?Nada/)
    act(() => termo.setRequests([{ ...request, items: [changed(['db'], ['db'])] }]))
    expect(item('api').textContent).not.toContain('Antes')
  })

  it('shows the files of Compose that it had before', async () => {
    const previous = { command: null, folder: '/work/loja', port: null, files: ['/work/loja/a.yaml'], needs: [] }
    const db = { type: 'container', command: null, change: 'changed', previous } as const
    await open({ ...request, items: [requestedItem('db', { ...db, files: ['/work/loja/a.yaml', '/work/loja/b.yaml'] })] })
    expect(item('db').textContent).toMatch(/a\.yaml.*b\.yaml.*Antes ?\/work\/loja\/a\.yaml$/)
    act(() => termo.setRequests([{ ...request, items: [requestedItem('db', { ...db, files: previous.files })] }]))
    expect(item('db').textContent).not.toContain('Antes')
  })

  describe('is answered', () => {
    const accept = () => button('Autorizar e iniciar')
    const isReady = () => accept().getAttribute('aria-disabled') === null

    it('only by a press made after it was there to be seen', async () => {
      await open()
      // Nothing that Enter or Space would press.
      expect(document.activeElement!.closest('button, a, input')).toBeNull()
      expect(dialog().contains(document.activeElement)).toBe(true)
      expect(isReady()).toBe(false)
      fireEvent.click(accept())
      fireEvent.click(button('Recusar'))
      expect(termo.called('answerRequest')).toEqual([])
      await wait(800)
      expect(isReady()).toBe(true)
      expect(fireEvent.keyDown(accept(), { key: 'Enter', repeat: true })).toBe(false)
      fireEvent.click(accept())
      fireEvent.click(accept())
      await wait()
      expect(termo.called('answerRequest')).toEqual([['r', true, 'one']])
    })

    it('not by the click that brings the window back', async () => {
      await open()
      await wait(800)
      vi.mocked(document.hasFocus).mockReturnValue(false)
      fireEvent.blur(window)
      vi.mocked(document.hasFocus).mockReturnValue(true)
      fireEvent.focus(window)
      fireEvent.click(accept())
      expect(termo.called('answerRequest')).toEqual([])
      await wait(800)
      expect(isReady()).toBe(true)
    })

    it('after the person had time to see what changed', async () => {
      await open()
      await wait(800)
      act(() => termo.setRequests([{ ...request, revision: 'two', items: [{ ...items[1]!, command: 'rm -rf .' }] }]))
      expect(item('api').textContent).toContain('rm -rf .')
      expect(within(dialog()).getByRole('status').textContent).toContain('O pedido mudou')
      expect(isReady()).toBe(false)
      fireEvent.click(accept())
      await wait(1000)
      expect(isReady()).toBe(false)
      await wait(1000)
      fireEvent.click(accept())
      await wait()
      expect(termo.called('answerRequest')).toEqual([['r', true, 'two']])
    })

    describe('when the list does not fit', () => {
      let top = 0
      const list = () => within(dialog()).getByRole('group', { name: 'O que vai rodar' })
      const scrollTo = (place: number) => {
        top = place
        fireEvent.scroll(list())
      }
      beforeEach(() => {
        top = 0
        vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(3000)
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
      })
      const openLong = async () => {
        await open()
        Object.defineProperty(list(), 'scrollTop', { get: () => top, set: (place: number) => (top = place) })
      }

      it('with yes only after its end was reached, once', async () => {
        await openLong()
        await wait(800)
        expect(dialog().textContent).toContain('Role até o fim para poder autorizar')
        expect(accept().getAttribute('aria-describedby')).toBe(within(dialog()).getByText(/Role até o fim/).id)
        fireEvent.click(accept())
        await wait()
        expect(termo.called('answerRequest')).toEqual([])
        scrollTo(1500)
        expect(isReady()).toBe(false)
        scrollTo(2800)
        expect(isReady()).toBe(true)
        scrollTo(0)
        expect(isReady()).toBe(true)
        fireEvent.click(accept())
        await wait()
        expect(termo.called('answerRequest')).toEqual([['r', true, 'one']])
      })

      it('from the top again once something changed, which it says', async () => {
        await openLong()
        scrollTo(2800)
        await wait(800)
        act(() => termo.setRequests([{ ...request, revision: 'two' }]))
        expect(top).toBe(0)
        expect(within(dialog()).getByRole('status').textContent).toContain('O pedido mudou')
        await wait(2000)
        expect(isReady()).toBe(false)
        scrollTo(2800)
        expect(isReady()).toBe(true)
      })

      it('with no without reading it', async () => {
        await open()
        await wait(800)
        fireEvent.click(button('Recusar'))
        await wait()
        expect(termo.called('answerRequest')).toEqual([['r', false, 'one']])
      })
    })

    it('with no, and the terminal gets the focus back', async () => {
      await open()
      await wait(800)
      fireEvent.click(button('Recusar'))
      await wait()
      expect(termo.called('answerRequest')).toEqual([['r', false, 'one']])
      noDialog()
      expect(document.activeElement?.tagName).toBe('TEXTAREA')
    })

    it('later, if it is closed', async () => {
      await open()
      fireEvent.click(button('Decidir depois'))
      noDialog()
      act(() => store.actions.openRequest('r'))
      fireEvent.keyDown(dialog(), { key: 'Escape' })
      noDialog()
      expect(termo.called('answerRequest')).toEqual([])
      expect(screen.getByRole('button', { name: 'Ver pedido de claude' })).toBeTruthy()
    })

    it('again after an error, which it shows', async () => {
      await open()
      await wait(800)
      termo.errors.answerRequest = 'Não foi possível salvar.'
      termo.codes.answerRequest = 'internal'
      fireEvent.click(accept())
      await wait()
      expect(within(dialog()).getByRole('alert').textContent).toBe('Não foi possível salvar.')
      delete termo.errors.answerRequest
      await wait(800)
      fireEvent.click(accept())
      await wait()
      expect(termo.called('answerRequest')).toHaveLength(2)
    })

    it('one after the other, when many sessions ask', async () => {
      act(() => termo.setRequests([request, serviceRequest('s', 2, [requestedItem('site')])]))
      act(() => store.actions.openRequest('r'))
      expect(dialog().textContent).toContain('Pedido 1 de 2')
      await wait(800)
      fireEvent.click(button('Ver o próximo'))
      expect(dialog().textContent).toContain('Pedido 2 de 2')
      expect(item('site')).toBeTruthy()
      // What went wrong with the other is not of this one.
      termo.errors.answerRequest = 'Não salvou o segundo.'
      termo.codes.answerRequest = 'internal'
      await wait(800)
      fireEvent.click(button('Recusar'))
      await wait()
      expect(within(dialog()).getByRole('alert')).toBeTruthy()
      fireEvent.click(button('Ver o próximo'))
      expect(dialog().textContent).toContain('Pedido 1 de 2')
      expect(within(dialog()).queryByRole('alert')).toBeNull()
      fireEvent.click(button('Ver o próximo'))
      // It is another one to look at.
      expect(isReady()).toBe(false)
      expect(within(dialog()).queryByRole('status')).toBeNull()
    })
  })
})
