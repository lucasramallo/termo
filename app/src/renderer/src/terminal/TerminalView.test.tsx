// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeTerminal, layout, notifyResize, openLink, webgl } from '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, session } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('terminals', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    Object.assign(layout, { width: 100, height: 30 })
    vi.stubGlobal('devicePixelRatio', 1)
    webgl.available = true
    termo = new FakeTermo()
    termo.projects = [project('api'), project('web')]
    termo.sessions = [
      session(1, 'api', { title: 'deploy', kind: 'claude' }),
      session(2, 'api', { title: 'testes' }),
      session(3, 'web', { title: 'site' })
    ]
    termo.layout = { version: 1, projectId: 'api', open: ['api', 'web'], panes: { api: [1, 2], web: [3] }, split: 0.56 }
  })

  afterEach(() => {
    cleanup()
    store.stop()
    vi.useRealTimers()
    expect(FakeTerminal.live).toEqual([])
    expect(termo.outputListeners.size).toBe(0)
    expect(webgl.live).toBe(0)
  })

  async function open(count = 2) {
    store = createStore(termo)
    store.start()
    render(
      <StrictMode>
        <App store={store} />
      </StrictMode>
    )
    await waitFor(() => expect(termo.called('attach')).toHaveLength(count))
    // The replies.
    await act(async () => {})
  }

  const terminal = (index = 0) => FakeTerminal.live[index]!
  const pane = (name: RegExp) => screen.getByRole('region', { name })
  const inPane = (name: RegExp) => within(pane(name))
  const focusIn = () => document.activeElement?.closest('section')?.getAttribute('aria-label')
  const terminalHasFocus = () => document.activeElement instanceof HTMLTextAreaElement
  const inSidebar = (name: string | RegExp) =>
    within(screen.getByRole('navigation', { name: 'Projetos e sessões' })).getByRole('button', { name })
  const chord = (key: string, more: object = {}) =>
    fireEvent.keyDown(document.activeElement!, {
      key,
      code: `Key${key.toUpperCase()}`,
      ctrlKey: true,
      shiftKey: true,
      ...more
    })

  describe('menu', () => {
    const rightClick = (index = 0) => {
      fireEvent.contextMenu(terminal(index).textarea!, { button: 2, clientX: 20, clientY: 30 })
    }
    const items = () => screen.queryAllByRole('menuitem').map((item) => item.querySelector('.name')!.textContent)
    const choose = (name: RegExp) => user.click(screen.getByRole('menuitem', { name }))

    it('copies the selection, as it is or without what the agent added', async () => {
      await open()
      terminal().selection = '● Done.  \n  Bye.'
      rightClick()
      expect(items()).toEqual(['Copiar', 'Copiar limpo', 'Colar', 'Selecionar tudo'])
      await choose(/^Copiar limpo/)
      expect(termo.called('copy')).toEqual([['Done.\nBye.']])
      expect(terminalHasFocus()).toBe(true)
      rightClick()
      await choose(/^Copiar$/)
      expect(termo.called('copy')[1]).toEqual(['● Done.  \n  Bye.'])
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('offers only what there is to do', async () => {
      await open()
      rightClick()
      expect(items()).toEqual(['Colar', 'Selecionar tudo'])
      await user.keyboard('{Escape}')
      terminal().selection = 'npm test'
      rightClick()
      expect(items()).toEqual(['Copiar', 'Colar', 'Selecionar tudo'])
    })

    it('pastes', async () => {
      await open()
      termo.clipboard = 'echo hi'
      rightClick()
      await choose(/^Colar/)
      await waitFor(() => expect(terminal().pasted).toEqual(['echo hi']))
    })

    it('keeps the right button from a program that follows the mouse', async () => {
      await open()
      const reached = vi.fn()
      terminal().textarea!.addEventListener('mousedown', reached)
      fireEvent.mouseDown(terminal().textarea!, { button: 2 })
      terminal().modes.mouseTrackingMode = 'vt200'
      fireEvent.mouseDown(terminal().textarea!, { button: 2 })
      fireEvent.mouseDown(terminal().textarea!, { button: 0 })
      expect(reached).toHaveBeenCalledTimes(2)
    })
  })

  describe('attaching', () => {
    it('attaches each pane once, after telling its size, even in StrictMode', async () => {
      await open()
      expect(termo.called('attach')).toEqual([[1], [2]])
      expect(FakeTerminal.live).toHaveLength(2)
      const names = termo.calls.map(([name]) => name)
      expect(names.indexOf('resize')).toBeLessThan(names.indexOf('attach'))
      expect(termo.called('resize')).toEqual([
        [1, 100, 30],
        [2, 100, 30]
      ])
    })

    it('waits for a size', async () => {
      Object.assign(layout, { width: 0, height: 0 })
      await open(0)
      expect(termo.called('resize')).toEqual([])
      Object.assign(layout, { width: 90, height: 20 })
      notifyResize()
      await waitFor(() => expect(termo.called('attach')).toHaveLength(2))
      expect(termo.called('resize')).toContainEqual([1, 90, 20])
    })

    it('detaches when the pane leaves', async () => {
      await open()
      await user.click(inSidebar('web'))
      await waitFor(() => expect(termo.called('attach')).toHaveLength(3))
      expect(termo.called('detach')).toEqual([[1], [2]])
      expect(FakeTerminal.live).toHaveLength(1)
      expect(webgl.live).toBe(1)
    })

    it('says why it could not attach', async () => {
      termo.errors.attach = 'A sessão não existe mais.'
      await open()
      const notice = () => screen.getByRole('status', { name: 'Avisos' }).textContent
      expect(notice()).toBe('A sessão não existe mais.')
      vi.useFakeTimers()
      act(() => store.actions.notify('outro aviso'))
      const attaches = () => termo.called('attach').filter(([id]) => id === 1).length
      // Not again by itself, but with the next fit, and in silence.
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(attaches()).toBe(1)
      notifyResize()
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(attaches()).toBe(2)
      expect(notice()).toBe('outro aviso')
      delete termo.errors.attach
      notifyResize()
      await act(() => vi.advanceTimersByTimeAsync(1000))
      notifyResize()
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(attaches()).toBe(3)
      termo.output(1, 0, 'olá')
      expect(terminal().written).toBe('olá')
    })

    it('sets the modes that the history does not bring', async () => {
      termo.replay = { replayStart: 5, replayEnd: 8, prelude: '\x1b[?1049h\x1b[?2004h' }
      await open()
      termo.output(1, 5, 'abc')
      expect(terminal().written).toBe('\x1b[?1049h\x1b[?2004habc')
      terminal().process()
      expect(termo.called('ack')).toEqual([[1, 8]])
    })

    it('drops the reply to an attach of a pane that left meanwhile', async () => {
      const replies: (() => void)[] = []
      const attach = termo.attach.bind(termo)
      termo.attach = async (id) => {
        const reply = await attach(id)
        await new Promise<void>((resolve) => replies.push(resolve))
        return reply
      }
      termo.replay = { replayStart: 0, replayEnd: 3 }
      await open()
      await waitFor(() => expect(replies).toHaveLength(2))
      const left = terminal()
      act(() => store.actions.hidePane(1))
      expect(termo.called('detach')).toEqual([[1]])
      termo.calls.length = 0
      await act(async () => replies.forEach((reply) => reply()))
      termo.output(1, 0, 'abc')
      left.process()
      expect(left.written).toBe('')
      expect(termo.calls.filter(([, id]) => id === 1)).toEqual([])
    })

    it('shows the output of its own session, and tells what was processed', async () => {
      await open()
      act(() => termo.output(2, 0, 'olá'))
      expect(terminal(0).written).toBe('')
      expect(terminal(1).written).toBe('olá')
      terminal(1).process()
      await waitFor(() => expect(termo.called('ack')).toEqual([[2, 4]]))
    })

    it('goes on without WebGL, from the start or after losing it', async () => {
      webgl.available = false
      await open()
      expect(FakeTerminal.live).toHaveLength(2)
      webgl.available = true
      await user.click(inSidebar('web'))
      await waitFor(() => expect(webgl.live).toBe(1))
      // The cells of the other renderer have another width.
      layout.width = 95
      webgl.loseContext()
      expect(webgl.live).toBe(0)
      expect(FakeTerminal.live).toHaveLength(1)
      await waitFor(() => expect(termo.called('resize').at(-1)).toEqual([3, 95, 30]))
    })
  })

  describe('size', () => {
    it('groups the changes, and leaves a hidden pane alone', async () => {
      await open()
      termo.calls.length = 0
      vi.useFakeTimers()
      for (const width of [90, 80, 70]) {
        layout.width = width
        notifyResize()
        vi.advanceTimersByTime(20)
      }
      expect(termo.called('resize')).toEqual([])
      vi.advanceTimersByTime(50)
      expect(termo.called('resize')).toEqual([
        [1, 70, 30],
        [2, 70, 30]
      ])
      Object.assign(layout, { width: 0, height: 0 })
      notifyResize()
      vi.runAllTimers()
      expect(termo.called('resize')).toHaveLength(2)
    })

    it('makes the program repaint after a gap, once the reset is processed', async () => {
      await open()
      termo.output(1, 0, 'abc')
      terminal().process()
      termo.calls.length = 0
      vi.useFakeTimers()
      termo.output(1, 9, 'def')
      expect(termo.called('resize')).toEqual([])
      terminal().process()
      expect(termo.called('resize')).toEqual([[1, 100, 29]])
      vi.runAllTimers()
      expect(termo.called('resize').at(-1)).toEqual([1, 100, 30])
    })

    it('sets the modes of a skip again after the reset', async () => {
      await open()
      termo.output(1, 0, 'abc')
      act(() => {
        termo.emit({ event: 'session.skipped', data: { id: 2, offset: 9, prelude: '\x1b[?1h' } })
        termo.emit({ event: 'session.skipped', data: { id: 1, offset: 9, prelude: '\x1b[?2004h' } })
      })
      termo.output(1, 9, 'def')
      expect(terminal(0).written).toBe('abc\x18\x1bc\x1b[?2004hdef')
      expect(terminal(1).written).toBe('\x18\x1bc\x1b[?1h')
      expect(store.getState().sessions).toHaveLength(3)
    })

    it('fits again when the scale of the screen changes', async () => {
      await open()
      termo.calls.length = 0
      vi.useFakeTimers()
      terminal().render()
      expect(vi.getTimerCount()).toBe(0)
      vi.stubGlobal('devicePixelRatio', 1.5)
      layout.width = 90
      terminal().render()
      vi.runAllTimers()
      expect(termo.called('resize')).toEqual([[1, 90, 30]])
      terminal().render()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('does not answer a change of the session with another', async () => {
      await open()
      termo.calls.length = 0
      vi.useFakeTimers()
      act(() => void termo.update(1, { cols: 100, rows: 30 }))
      vi.runAllTimers()
      expect(termo.calls).toEqual([])
      expect(FakeTerminal.live).toHaveLength(2)
    })

    it('makes the program repaint after the history, ending with the right size', async () => {
      termo.replay = { replayStart: 0, replayEnd: 3 }
      await open()
      termo.calls.length = 0
      vi.useFakeTimers()
      termo.output(1, 0, 'abc')
      terminal().process()
      expect(termo.called('resize')).toEqual([[1, 100, 29]])
      vi.runAllTimers()
      expect(termo.called('resize').at(-1)).toEqual([1, 100, 30])
    })
  })

  it('goes on after an update without attaching again, and tells the program about the focus', async () => {
    await open()
    termo.output(1, 0, '\x1b[?1004h')
    terminal().process()
    termo.calls.length = 0
    act(() => termo.setStatus('updating'))
    termo.output(1, 8, 'abc')
    act(() => termo.setStatus('connected'))
    expect(termo.called('attach')).toEqual([])
    expect(termo.called('input')).toEqual([[1, terminalHasFocus() ? '\x1b[I' : '\x1b[O']])
    expect(terminal().written).toBe('\x1b[?1004habc')
  })

  describe('input', () => {
    it('is what is typed, but not what answers the history', async () => {
      termo.replay = { replayStart: 0, replayEnd: 3 }
      await open()
      termo.output(1, 0, 'abc')
      terminal().say('\x1b[?1;2c')
      terminal().process()
      expect(termo.called('input')).toEqual([])
      terminal().say('ls')
      terminal().say('\x1b[M\xff', true)
      expect(termo.called('input')).toEqual([
        [1, 'ls'],
        [1, Uint8Array.of(0x1b, 0x5b, 0x4d, 0xff)]
      ])
    })

    it('answers a program from its start in a session created here, but only at first', async () => {
      await open()
      termo.replay = { replayStart: 0, replayEnd: 3 }
      await act(() => store.actions.createSession('api', 'codex'))
      await waitFor(() => expect(termo.called('attach').at(-1)).toEqual([4]))
      await act(async () => {})
      const created = terminal(2)
      termo.output(4, 0, 'abc')
      created.say('\x1b[?1;2c')
      expect(termo.called('input')).toEqual([[4, '\x1b[?1;2c']])

      // Hidden and shown again, its history has been answered.
      act(() => store.actions.hidePane(4))
      act(() => store.actions.showSession(4))
      await waitFor(() => expect(termo.called('attach').filter(([id]) => id === 4)).toHaveLength(2))
      await act(async () => {})
      termo.output(4, 0, 'abc')
      FakeTerminal.live.at(-1)!.say('\x1b[?1;2c')
      expect(termo.called('input')).toHaveLength(1)
    })

    it('does not answer the history of a session created elsewhere', async () => {
      await open()
      termo.replay = { replayStart: 0, replayEnd: 3 }
      const other = session(9, 'api')
      termo.sessions.push(other)
      act(() => termo.emit({ event: 'session.created', data: other }))
      act(() => store.actions.showSession(9))
      await waitFor(() => expect(termo.called('attach').at(-1)).toEqual([9]))
      await act(async () => {})
      FakeTerminal.live.at(-1)!.say('\x1b[?1;2c')
      expect(termo.called('input')).toEqual([])
    })

    it('waits, if typed, for the program to be able to take it', async () => {
      termo.replay = { replayStart: 0, replayEnd: 3 }
      await open()
      const type = (key: string, more: object = {}) => fireEvent.keyDown(terminal().textarea!, { key, code: key, ...more })
      termo.output(1, 0, 'abc')
      type('l')
      terminal().say('\x1b[?1;2c')
      type('Enter', { shiftKey: true })
      expect(termo.called('input')).toEqual([])
      terminal().process()
      expect(termo.called('input')).toEqual([[1, 'l\x1b\r']])
      type('s')
      expect(termo.called('input')).toEqual([[1, 'l\x1b\r'], [1, 's']])
    })

    it('waits for the attach, and is dropped if it fails', async () => {
      const reply = Promise.withResolvers<void>()
      const attach = termo.attach.bind(termo)
      termo.attach = (id) => reply.promise.then(() => attach(id))
      store = createStore(termo)
      store.start()
      render(<App store={store} />)
      await waitFor(() => expect(terminal(1)?.textarea).toBeTruthy())
      const type = (index: number, key: string) => fireEvent.keyDown(terminal(index).textarea!, { key, code: key })
      type(1, 'x')
      await act(async () => reply.resolve())
      expect(termo.called('input')).toEqual([[2, 'x']])

      termo.calls.length = 0
      termo.errors.attach = 'A sessão não existe mais.'
      act(() => store.actions.hidePane(2))
      act(() => store.actions.showSession(2))
      await waitFor(() => expect(terminal(1)?.textarea).toBeTruthy())
      type(1, 'y')
      await waitFor(() => expect(store.getState().toast).toBeTruthy())
      type(1, 'z')
      delete termo.errors.attach
      notifyResize()
      await waitFor(() => expect(termo.called('attach')).toHaveLength(2))
      await act(async () => {})
      expect(termo.called('input')).toEqual([])
    })

    it('goes nowhere while a session that was asked for is on its way', async () => {
      await open()
      const reply = Promise.withResolvers<void>()
      const create = termo.createSession.bind(termo)
      termo.createSession = (params) => reply.promise.then(() => create(params))
      const type = (key: string) => fireEvent.keyDown(document.activeElement!, { key, code: key })
      await waitFor(() => expect(terminalHasFocus()).toBe(true))
      type('a')
      chord('!', { code: 'Digit1' })
      expect(type('b')).toBe(false)
      expect(termo.called('input')).toEqual([[1, 'a']])
      await act(async () => reply.resolve())
      await waitFor(() => expect(focusIn()).toMatch(/^shell/))
      type('c')
      expect(termo.called('input')).toEqual([[1, 'a'], [4, 'c']])

      // If it is refused, the terminal that was there has the keys again.
      termo.errors.createSession = 'Não foi possível abrir a sessão.'
      await act(async () => void chord('!', { code: 'Digit1' }))
      type('d')
      expect(termo.called('input').at(-1)).toEqual([4, 'd'])
    })

    it('has nobody to go to after the session ends, which the pane tells', async () => {
      await open()
      act(() => void termo.update(1, { status: 'exited', exitCode: 127 }))
      expect(terminal().options.disableStdin).toBe(true)
      expect(inPane(/^deploy/).getByText('Claude Code · Encerrada, código 127')).toBeTruthy()
    })

    it('breaks the line with Shift+Enter in agents only', async () => {
      await open()
      const enter = { key: 'Enter', code: 'Enter', shiftKey: true }
      fireEvent.keyDown(terminal(0).textarea!, enter)
      fireEvent.keyDown(terminal(1).textarea!, enter)
      expect(termo.called('input')).toEqual([
        [1, '\x1b\r'],
        [2, 'Enter']
      ])
    })

    it('has no part of a shortcut, in any event of its keys', async () => {
      await open()
      terminal().focus()
      const keys = { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }
      expect(fireEvent.keyDown(document.activeElement!, keys)).toBe(false)
      fireEvent.keyPress(document.activeElement!, keys)
      fireEvent.keyUp(document.activeElement!, keys)
      expect(termo.called('input')).toEqual([])
      fireEvent.keyDown(document.activeElement!, { key: 'v', code: 'KeyV', ctrlKey: true })
      expect(termo.called('input')).toEqual([[1, 'v']])
    })

    it('copies the selection, and does nothing without one', async () => {
      await open()
      terminal().focus()
      chord('c')
      terminal().selection = 'texto'
      chord('c')
      expect(termo.called('copy')).toEqual([['texto']])
      expect(termo.called('input')).toEqual([])
    })

    it('pastes with the shortcut or from the browser, without control sequences', async () => {
      await open()
      termo.clipboard = 'a\nb\x1b[201~c'
      terminal().focus()
      chord('v')
      await waitFor(() => expect(terminal().pasted).toEqual(['a\nb\u241b[201~c']))
      const native = fireEvent.paste(terminal().textarea!, { clipboardData: { getData: () => 'outro' } })
      expect(native).toBe(false)
      expect(terminal().pasted).toHaveLength(2)
      expect(termo.called('input')).toEqual([])
    })

    it('refuses to paste more than 8 MiB', async () => {
      await open()
      const paste = (text: string) => fireEvent.paste(terminal().textarea!, { clipboardData: { getData: () => text } })
      paste('é'.repeat(4 * 1024 * 1024))
      expect(terminal().pasted).toHaveLength(1)
      paste(`${'é'.repeat(4 * 1024 * 1024)}a`)
      expect(terminal().pasted).toHaveLength(1)
      expect(screen.getByRole('status', { name: 'Avisos' }).textContent).toBe(
        'O texto é grande demais para colar. O limite é de 8 MB.'
      )
    })

    it('opens links with Ctrl held', async () => {
      await open()
      openLink({ ctrlKey: false }, 'https://a.dev')
      openLink({ ctrlKey: true }, 'https://b.dev')
      expect(termo.called('openLink')).toEqual([['https://b.dev']])
    })
  })

  describe('reports of the focus', () => {
    const ON = '\x1b[?1004h'
    const OFF = '\x1b[?1004l'
    const IN = '\x1b[I'
    const OUT = '\x1b[O'
    let windowHasFocus: boolean

    beforeEach(() => {
      windowHasFocus = true
      vi.spyOn(document, 'hasFocus').mockImplementation(() => windowHasFocus)
    })

    afterEach(() => vi.restoreAllMocks())

    async function openWith(history: string, prelude = '') {
      termo.replay = { replayStart: 5, replayEnd: 5 + history.length, prelude }
      await open()
    }

    it('wait for the end of the history, and then tell the current one once', async () => {
      await openWith('abc', ON)
      termo.output(1, 5, 'ab')
      termo.output(2, 5, 'abc')
      terminal(0).process()
      // Nor what happens meanwhile.
      act(() => terminal(1).focus())
      act(() => terminal(0).focus())
      expect(termo.called('input')).toEqual([])
      terminal(1).process()
      expect(termo.called('input')).toEqual([[2, OUT]])
      termo.output(1, 7, 'c')
      terminal(0).process()
      expect(termo.called('input')).toEqual([
        [2, OUT],
        [1, IN]
      ])
      // From here on xterm.js tells.
      act(() => terminal(1).focus())
      expect(termo.called('input').slice(2)).toEqual([
        [1, OUT],
        [2, IN]
      ])
    })

    it('are of the window too', async () => {
      await openWith('abc', ON)
      windowHasFocus = false
      termo.output(1, 5, 'abc')
      terminal().process()
      expect(document.activeElement).toBe(terminal().textarea)
      expect(termo.called('input')).toEqual([[1, OUT]])
    })

    it('go only to a program that wants them at the end of the history', async () => {
      const history = `${ON}abc${OFF}$ `
      await openWith(history, ON)
      termo.output(1, 5, history)
      terminal(0).process()
      act(() => terminal(1).focus())
      expect(termo.called('input')).toEqual([])
      termo.output(2, 5, `${OFF}${ON}`.padEnd(history.length))
      terminal(1).process()
      expect(termo.called('input')).toEqual([[2, IN]])
    })

    it('consider the live output that came with the history', async () => {
      await openWith('abc', ON)
      termo.output(1, 5, `abc${OFF}$ `)
      terminal().process()
      expect(termo.called('input')).toEqual([])
    })

    it('do not answer the history even in a session created here', async () => {
      await open()
      const history = `${ON}abc${OFF}$ `
      termo.replay = { replayStart: 0, replayEnd: history.length }
      await act(() => store.actions.createSession('api', 'codex'))
      await waitFor(() => expect(termo.called('attach').at(-1)).toEqual([4]))
      await act(async () => {})
      termo.output(4, 0, history)
      terminal(2).process()
      expect(termo.called('input')).toEqual([])
    })

    it('are told once by xterm.js when a program asks for them live', async () => {
      await open()
      termo.output(1, 0, ON)
      terminal().process()
      expect(termo.called('input')).toEqual([[1, IN]])
    })

    it('wait for the output after a gap', async () => {
      await open()
      const skip = (id: number) =>
        act(() => termo.emit({ event: 'session.skipped', data: { id, offset: 9, prelude: ON } }))
      skip(1)
      skip(2)
      terminal(0).process()
      terminal(1).process()
      expect(termo.called('input')).toEqual([])
      termo.output(1, 9, 'abc')
      termo.output(2, 9, `${OFF}$ `)
      terminal(0).process()
      terminal(1).process()
      expect(termo.called('input')).toEqual([[1, IN]])
    })

    it('are not sent to a session that ended', async () => {
      await openWith('abc', ON)
      act(() => void termo.update(1, { status: 'exited', exitCode: 0 }))
      termo.output(1, 5, 'abc')
      terminal().process()
      expect(termo.called('input')).toEqual([])
    })
  })

  describe('shortcuts', () => {
    it('work in a terminal, without reaching the program', async () => {
      await open()
      terminal().focus()
      chord('m')
      expect(store.getState().maximized).toBe(true)
      chord('m')
      fireEvent.keyDown(document.activeElement!, { key: '2', code: 'Digit2', altKey: true })
      expect(focusIn()).toBe('testes, painel 2 de 2')
      chord('w')
      expect(screen.queryByRole('region', { name: /^testes/ })).toBeNull()
      chord('t')
      expect(screen.getByRole('dialog', { name: 'Nova sessão' })).toBeTruthy()
      expect(termo.called('input')).toEqual([])
    })

    it('work without a terminal in focus, but not behind a dialog or when held down', async () => {
      await open()
      inSidebar('Nova sessão').focus()
      chord('w', { repeat: true })
      expect(store.getState().layout.panes['api']).toEqual([1, 2])
      chord('w')
      expect(store.getState().layout.panes['api']).toEqual([2])
      inSidebar('Nova sessão').focus()
      chord('t')
      expect(chord('w')).toBe(false)
      expect(store.getState().layout.panes['api']).toEqual([2])
    })
  })

  describe('focus', () => {
    it('starts in the terminal of the focused pane, and follows it', async () => {
      await open()
      expect([focusIn(), terminalHasFocus()]).toEqual(['deploy, painel 1 de 2', true])
      act(() => store.actions.focusPane(2))
      expect([focusIn(), terminalHasFocus()]).toEqual(['testes, painel 2 de 2', true])
    })

    it('leaves the buttons of a pane within reach', async () => {
      await open()
      const button = inPane(/^testes/).getByRole('button', { name: 'Tirar da tela' })
      act(() => button.focus())
      expect(store.getState().focusedId).toBe(2)
      expect(document.activeElement).toBe(button)
    })

    it('comes back when the session in focus is clicked in the sidebar', async () => {
      await open()
      await user.click(inSidebar(/^deploy/))
      expect([focusIn(), terminalHasFocus()]).toEqual(['deploy, painel 1 de 2', true])
    })

    it.each(['novo{Enter}', '{Escape}'])('comes back after renaming in the pane with %s', async (keys) => {
      await open()
      await user.dblClick(inPane(/^testes/).getByText('testes'))
      expect(document.activeElement).toBeInstanceOf(HTMLInputElement)
      await user.keyboard(keys)
      expect(focusIn()).toMatch(/painel 2 de 2$/)
      expect(terminalHasFocus()).toBe(true)
    })

    it('goes to the neighbour of a pane that leaves, and to the button when none is left', async () => {
      await open()
      await user.click(inPane(/^deploy/).getByRole('button', { name: 'Tirar da tela' }))
      expect([focusIn(), terminalHasFocus()]).toEqual(['testes', true])
      await user.click(inPane(/^testes/).getByRole('button', { name: 'Tirar da tela' }))
      expect(document.activeElement).toBe(
        within(screen.getByRole('main')).getByRole('button', { name: 'Nova sessão' })
      )
    })

    it('goes to a terminal after ending a session', async () => {
      await open()
      await user.click(inSidebar('Encerrar deploy'))
      expect(terminalHasFocus()).toBe(false)
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Encerrar' }))
      await waitFor(() => expect([focusIn(), terminalHasFocus()]).toEqual(['testes', true]))
    })

    it('goes to a terminal after ending a session that was not in focus', async () => {
      await open()
      await user.click(inSidebar('Encerrar testes'))
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Encerrar' }))
      await waitFor(() => expect([focusIn(), terminalHasFocus()]).toEqual(['deploy', true]))
    })

    it('comes back after a click on the bar of a pane', async () => {
      await open()
      for (const name of [/^deploy/, /^testes/]) {
        await user.click(pane(name).querySelector('.pane-bar')!)
        expect([focusIn(), terminalHasFocus()]).toEqual([expect.stringMatching(name), true])
      }
    })

    it.each([
      ['the title of the project', () => screen.getByRole('heading', { level: 1 })],
      ['the blank part of the sidebar', () => screen.getByRole('navigation', { name: 'Projetos e sessões' })],
      ['the margin of the grid', () => document.querySelector('.panes')!]
    ])('comes back after a click on %s', async (_, blank) => {
      await open()
      await user.click(blank())
      await waitFor(() => expect([focusIn(), terminalHasFocus()]).toEqual(['deploy, painel 1 de 2', true]))
    })

    it('comes back after a click outside a dialog', async () => {
      await open()
      await user.click(inSidebar('Nova sessão'))
      await user.click(screen.getByRole('dialog'))
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => expect([focusIn(), terminalHasFocus()]).toEqual(['deploy, painel 1 de 2', true]))
    })

    it('comes back after a click outside that ends a renaming', async () => {
      await open()
      await user.dblClick(inPane(/^testes/).getByText('testes'))
      await user.keyboard('novo')
      await user.click(screen.getByRole('heading', { level: 1 }))
      expect(termo.called('renameSession')).toEqual([[2, 'novo']])
      await waitFor(() => expect([focusIn(), terminalHasFocus()]).toEqual(['novo, painel 2 de 2', true]))
    })

    it('stays in an open dialog', async () => {
      await open()
      await user.click(inSidebar('Encerrar deploy'))
      const cancel = within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancelar' })
      act(() => store.actions.focusPane(2))
      act(() => store.actions.focusTerminal())
      expect(document.activeElement).toBe(cancel)
    })
  })
})
