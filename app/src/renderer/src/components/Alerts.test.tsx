// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, session, withAgent } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('Alerts', () => {
  let termo: FakeTermo
  let store: Store
  const list = () => within(screen.getByRole('list', { name: 'Notificações' }))
  const texts = () => list().queryAllByRole('listitem').map((item) => item.textContent)
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const call = (id: number, status: 'needs' | 'done' | 'failed', detail: string | null = null) =>
    act(async () => {
      const { agent } = withAgent(status)
      termo.update(id, { agent: { ...agent!, detail }, unread: true })
      termo.emit({ event: 'session.attention', data: { id, status } })
    })

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    termo = new FakeTermo()
    termo.projects = [project('api'), project('web')]
    termo.sessions = [1, 2, 3, 4, 5].map((id) => session(id, id < 5 ? 'api' : 'web', { title: `s${id}` }))
    termo.layout = { version: 1, projectId: 'api', open: ['api'], panes: { api: [1, 2] }, split: 0.56 }
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await wait(0)
  })

  afterEach(() => {
    cleanup()
    store.stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('says what an agent wants, and opens its session', async () => {
    await call(5, 'needs', 'npm run migrate')
    expect(texts()).toEqual(['Claude Code precisa de vocêweb · s5npm run migrate'])
    fireEvent.click(list().getByRole('button', { name: /^Claude Code precisa de você/ }))
    await wait(0)
    expect(store.getState()).toMatchObject({ focusedId: 5, layout: { projectId: 'web' } })
    expect(texts()).toEqual([])
  })

  it('keeps a request, and takes the others away after a while', async () => {
    await call(3, 'needs')
    await call(4, 'done')
    expect(texts()).toEqual(['Claude Code terminouapi · s4', 'Claude Code precisa de vocêapi · s3'])
    await wait(8000)
    expect(texts()).toEqual(['Claude Code precisa de vocêapi · s3'])
    await wait(60_000)
    expect(texts()).toHaveLength(1)
    fireEvent.click(list().getByRole('button', { name: 'Dispensar: Claude Code precisa de você' }))
    expect(texts()).toEqual([])
  })

  it('waits for the person to be back, and while the mouse is on it', async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false)
    fireEvent.blur(window)
    await call(3, 'done')
    await wait(60_000)
    expect(texts()).toHaveLength(1)
    vi.mocked(document.hasFocus).mockReturnValue(true)
    fireEvent.focus(window)
    fireEvent.mouseEnter(list().getByRole('listitem'))
    await wait(60_000)
    expect(texts()).toHaveLength(1)
    fireEvent.mouseLeave(list().getByRole('listitem'))
    await wait(8000)
    expect(texts()).toEqual([])
  })

  it('shows the three newest, and none over Agora', async () => {
    for (const id of [2, 3, 4, 5]) await call(id, 'needs')
    expect(texts().map((text) => text?.slice(-2))).toEqual(['s5', 's4', 's3'])
    fireEvent.click(screen.getByRole('button', { name: /^Agora/ }))
    expect(texts()).toEqual([])
  })

  it('shows over Agora the ones of what the area leaves out, without taking the focus', async () => {
    act(() => termo.changeArea({ name: 'Trabalho', projects: ['api'] }))
    act(() => store.actions.chooseArea('Trabalho'))
    fireEvent.click(screen.getByRole('button', { name: /^Agora/ }))
    const focused = document.activeElement
    await call(5, 'failed')
    // Newer, and already in Agora.
    for (const id of [2, 3, 4]) await call(id, 'needs')
    expect(texts()).toEqual(['Claude Code falhouweb · s5'])
    expect(document.activeElement).toBe(focused)
    act(() => store.actions.chooseArea(null))
    expect(texts()).toEqual([])
    act(() => store.actions.chooseArea('Trabalho'))
    fireEvent.click(list().getByRole('button', { name: /^Claude Code falhou/ }))
    expect(store.getState()).toMatchObject({ view: 'project', focusedId: 5, layout: { projectId: 'web', area: null } })
  })
})
