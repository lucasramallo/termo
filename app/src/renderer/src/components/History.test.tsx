// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, session } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('Histórico', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    termo = new FakeTermo()
    termo.projects = [project('api', '/work/api', 'casa'), project('web', '/work/web', null)]
    termo.sessions = [session(1, 'api', { title: 'testes' })]
    termo.conversationList = [
      { id: 'c1', projectId: 'web', title: 'Deploy da loja', at: Date.now() },
      { id: 'c2', projectId: 'api', title: 'x'.repeat(100), at: 0 }
    ]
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
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
  }
  const enter = () => user.click(screen.getByRole('button', { name: 'Histórico' }))
  const page = () => within(screen.getByRole('region', { name: 'Histórico' }))
  const titles = () => page().queryAllByRole('article').map((row) => row.getAttribute('aria-label'))

  it('reads the conversations only when it opens, and goes back to one', async () => {
    await open()
    expect(termo.called('conversations')).toEqual([])
    await enter()
    expect(titles()).toEqual(['Deploy da loja', 'x'.repeat(100)])
    expect(page().getAllByRole('heading').map(({ textContent }) => textContent)).toEqual(['Hoje 1', 'Mais antigas 1'])
    await user.dblClick(page().getByRole('button', { name: 'Deploy da loja' }))
    expect(termo.called('createSession')).toEqual([
      [{ projectId: 'web', kind: 'claude', cols: 80, rows: 24, resume: 'c1', title: 'Deploy da loja' }]
    ])
    await waitFor(() => expect(store.getState()).toMatchObject({ view: 'project', focusedId: 2 }))
  })

  it('goes to the session where the conversation is open', async () => {
    termo.sessions = [session(1, 'api'), session(2, 'web', { conversation: 'c1' })]
    await open()
    await enter()
    expect(page().getByRole('article', { name: 'Deploy da loja' }).textContent).toContain('Aberta')
    await user.click(page().getByRole('button', { name: 'Deploy da loja' }))
    expect(termo.called('createSession')).toEqual([])
    expect(store.getState()).toMatchObject({ view: 'project', focusedId: 2 })
  })

  it('takes a title that the engine accepts', async () => {
    await open()
    await enter()
    await user.click(page().getByRole('button', { name: /^xxx/ }))
    expect(termo.called('createSession')).toMatchObject([[{ title: 'x'.repeat(80) }]])
  })

  it('filters by what is typed, and by the area', async () => {
    await open()
    await enter()
    await user.keyboard('LOJA')
    expect(titles()).toEqual(['Deploy da loja'])
    await user.keyboard('!')
    expect(page().getByRole('status').textContent).toBe('Nenhuma conversa com esse texto.')
    await user.clear(page().getByRole('textbox'))
    act(() => store.actions.chooseArea('casa'))
    expect(titles()).toEqual(['x'.repeat(100)])
  })

  it('is not offered with an engine that cannot resume', async () => {
    termo.conversationList = undefined
    await open()
    expect(screen.queryByRole('button', { name: 'Histórico' })).toBeNull()
  })
})
