// The xterm.js terminal of a session: what it shows comes from the engine, and
// what is typed goes back to it.

import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import type { SessionKind, TermoApi } from '../../../shared/api'
import { keysOf } from '../state/shortcuts'
import { cleanCopy } from './clean-copy'
import { keymap } from './keymap'
import { OutputStream } from './output-stream'
import { PtySize } from './pty-size'
import { appearance, FONT_FAMILY, themeFor } from './theme'

const RESIZE_DELAY_MS = 50
/** The engine drops input without telling when more than 16 MiB are waiting. */
const MAX_PASTE_BYTES = 8 * 1024 * 1024
/** Aborts a sequence cut in half, then resets the terminal. */
const RESET = '\x18\x1bc'
/** What tells a program about the focus, if it asks with the mode 1004. */
const FOCUS_IN = '\x1b[I'
const FOCUS_OUT = '\x1b[O'

export interface SessionTerminalOptions {
  api: TermoApi
  id: number
  /** Where it is drawn. Without a size, as in a hidden pane, it waits. */
  container: HTMLElement
  /** Its name for screen readers. */
  label: string
  /** To read, select and copy only. Keys that move the focus go on doing it. */
  readOnly: boolean
  /** Called when it attaches: whether no terminal ever attached to the session. */
  claimUnseen: () => boolean
  /** It is on the page and can take the focus. */
  onOpen: () => void
  /** Something to tell the person. */
  onError: (message: string) => void
  /** It could not attach, for this reason. */
  onRefused: (message: string) => void
  /** The person asked for the menu, at the cursor. */
  onMenu: (menu: TerminalMenu) => void
}

/** What can be done where the menu was asked for, with what was there then. */
export interface TerminalMenu {
  /** The terminal, which had the focus and takes it back. */
  opener: HTMLElement
  left: number
  top: number
  /** Empty without a selection. */
  selection: string
  /** The selection without what an agent adds to what it says. */
  cleaned: string
  link: string | null
  canPaste: boolean
}

let fonts: Promise<unknown> | undefined

/** Every subset, since WebGL keeps the first drawing of each character. */
function loadFonts(): Promise<unknown> {
  const faces = [...document.fonts].filter(({ family }) => family.replaceAll(/["']/g, '') === FONT_FAMILY)
  fonts ??= Promise.allSettled(faces.map((face) => face.load()))
  return fonts
}

function isTooLarge(text: string): boolean {
  // A UTF-16 unit takes one to three bytes in UTF-8.
  if (text.length * 3 <= MAX_PASTE_BYTES) return false
  return text.length > MAX_PASTE_BYTES || new TextEncoder().encode(text).length > MAX_PASTE_BYTES
}

export class SessionTerminal {
  private readonly options: SessionTerminalOptions
  private readonly terminal: Terminal
  private readonly fitAddon = new FitAddon()
  private readonly size: PtySize
  private readonly stream: OutputStream
  private readonly observer = new ResizeObserver(() => this.fitSoon())
  private webgl: WebglAddon | undefined
  private fitTimer: ReturnType<typeof setTimeout> | undefined
  private stopOutput: (() => void) | undefined
  private attachFailed = false
  /** With the pane hidden, the repaint waits for it to be back. */
  private repaintPending = false
  /** Of the screen when it was last fitted. */
  private scale = 0
  private exited = false
  /** The one of an agent becomes a shell when the agent ends. */
  private kind: SessionKind = 'shell'
  private disposed = false
  /** Typed during the attach and its history, until the program can take it. */
  private held = ''
  /** Under the mouse. */
  private link: string | null = null

  constructor(options: SessionTerminalOptions) {
    this.options = options
    const { api, id } = options
    const openLink = (event: MouseEvent, url: string) => {
      if (api.platform === 'darwin' ? event.metaKey : event.ctrlKey) api.openLink(url)
    }
    const hover = (_: MouseEvent, url: string) => {
      this.link = url
      options.container.title = `${url}\n${keysOf('open-link', api.platform)} para abrir`
    }
    const leave = () => {
      this.link = null
      options.container.removeAttribute('title')
    }

    const terminal = new Terminal({
      ...appearance,
      theme: themeFor({ focused: false, exited: options.readOnly }),
      disableStdin: options.readOnly,
      scrollback: 10000,
      // The Unicode versions are still a proposal in xterm.js.
      allowProposedApi: true,
      linkHandler: { activate: openLink, hover, leave }
    })
    this.terminal = terminal
    terminal.loadAddon(this.fitAddon)
    terminal.loadAddon(new Unicode11Addon())
    terminal.unicode.activeVersion = '11'
    terminal.loadAddon(new WebLinksAddon(openLink, { hover, leave }))
    terminal.attachCustomKeyEventHandler((event) => this.handleKey(event))

    this.size = new PtySize((cols, rows) => {
      if (!this.exited) api.resize(id, cols, rows)
    })
    this.stream = new OutputStream({
      write: (data, done) => terminal.write(data, done),
      // `terminal.reset()` would go ahead of what is waiting to be processed.
      reset: (prelude, done) =>
        // As bytes, like the output: half a character may be waiting for the rest.
        terminal.write(new TextEncoder().encode(RESET + prelude), () => {
          done()
          // What a full-screen program had drawn is gone.
          this.requestRepaint()
        }),
      ack: (offset) => api.ack(id, offset),
      onReplayed: () => {
        this.release()
        this.requestRepaint()
      },
      onCaughtUp: () => this.reportFocus()
    })
    // One that only reads answers nothing either, which another terminal does.
    const accepts = () => !options.readOnly && this.stream.acceptsInput
    // Before `onData`, which does not tell what is typed from what answers the history.
    terminal.onKey(({ key }) => this.hold(key))
    terminal.onData((data) => {
      // While the screen is behind, the mode may be of a program that is gone,
      // and the shell would show the report as typing.
      if (!this.stream.isCaughtUp && (data === FOCUS_IN || data === FOCUS_OUT)) return
      if (accepts()) api.input(id, data)
    })
    terminal.onBinary((data) => {
      if (accepts()) api.input(id, Uint8Array.from(data, (char) => char.charCodeAt(0)))
    })
    // On a screen with another scale the cells change, but not the pane. xterm.js
    // draws again by then, already with the new cells.
    terminal.onRender(() => {
      if (window.devicePixelRatio !== this.scale) this.fitSoon()
    })
    // Before xterm.js, so that every way of pasting has the same limit.
    options.container.addEventListener('paste', this.handlePaste, true)
    options.container.addEventListener('mousedown', this.handleMouseDown, true)
    options.container.addEventListener('contextmenu', this.handleContextMenu)

    void this.open()
  }

  focus(): void {
    this.terminal.focus()
  }

  /** What a session that exited shows stays, but there is nobody to type to. */
  update(state: { focused: boolean; exited: boolean; kind: SessionKind }): void {
    this.exited = state.exited
    this.kind = state.kind
    const { readOnly } = this.options
    this.terminal.options.disableStdin = state.exited || readOnly
    this.terminal.options.theme = themeFor({ ...state, exited: state.exited || readOnly })
  }

  /** Another engine goes on with the session. The one before told the program that nobody was looking. */
  resume(): void {
    // Otherwise it is still to be told.
    if (this.stream.isCaughtUp) this.reportFocus()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.fitTimer)
    this.observer.disconnect()
    this.options.container.removeEventListener('paste', this.handlePaste, true)
    this.options.container.removeEventListener('mousedown', this.handleMouseDown, true)
    this.options.container.removeEventListener('contextmenu', this.handleContextMenu)
    this.size.dispose()
    this.stream.dispose()
    if (this.stopOutput) {
      this.stopOutput()
      this.options.api.detach(this.options.id)
    }
    this.releaseWebgl()
    this.terminal.dispose()
  }

  selectAll(): void {
    this.terminal.selectAll()
  }

  /** What the clipboard has. */
  pasteClipboard(): void {
    void this.options.api.paste().then((text) => this.paste(text))
  }

  private async open(): Promise<void> {
    // The size of a cell is measured once, when it opens.
    await loadFonts()
    if (this.disposed) return
    const { container, label, onOpen } = this.options
    this.terminal.open(container)
    this.terminal.textarea?.setAttribute('aria-label', label)
    this.loadWebgl()
    this.observer.observe(container)
    this.fit()
    onOpen()
  }

  private loadWebgl(): void {
    const addon = new WebglAddon()
    try {
      this.terminal.loadAddon(addon)
    } catch {
      // Without WebGL, xterm.js goes on with its default renderer.
      addon.dispose()
      return
    }
    this.webgl = addon
    addon.onContextLoss(() => {
      this.releaseWebgl()
      // The cells of the default renderer have another width.
      this.fitSoon()
    })
  }

  /** The page can only have a few contexts, and would keep this one until it is collected. */
  private releaseWebgl(): void {
    if (!this.webgl) return
    const canvases = [...this.options.container.querySelectorAll('canvas')]
    this.webgl.dispose()
    this.webgl = undefined
    for (const canvas of canvases) canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
  }

  private get visible(): boolean {
    const { clientWidth, clientHeight } = this.options.container
    return clientWidth > 0 && clientHeight > 0
  }

  private fitSoon(): void {
    clearTimeout(this.fitTimer)
    this.fitTimer = setTimeout(() => this.fit(), RESIZE_DELAY_MS)
  }

  private fit(): void {
    if (!this.visible) return
    this.scale = window.devicePixelRatio
    this.fitAddon.fit()
    this.size.fit(this.terminal.cols, this.terminal.rows)
    if (!this.stopOutput) void this.attach()
    this.repaint()
  }

  /** In place of the reports that were held back until now. */
  private reportFocus(): void {
    if (!this.terminal.modes.sendFocusMode) return
    const { textarea } = this.terminal
    // The page keeps its active element when the window loses the focus.
    const focused = textarea !== undefined && document.activeElement === textarea && document.hasFocus()
    this.terminal.input(focused ? FOCUS_IN : FOCUS_OUT, false)
  }

  private requestRepaint(): void {
    this.repaintPending = true
    this.repaint()
  }

  private repaint(): void {
    if (this.disposed || !this.repaintPending || !this.visible) return
    this.repaintPending = false
    this.size.repaint()
  }

  private async attach(): Promise<void> {
    const { api, id, onRefused } = this.options
    const stops = [
      api.onOutput((session, offset, data) => {
        if (session === id) this.stream.receive(offset, data)
      }),
      // Arrives in order with the output.
      api.onEvent(({ event, data }) => {
        if (event === 'session.skipped' && data.id === id) this.stream.skip(data.offset, data.prelude)
      })
    ]
    this.stopOutput = () => stops.forEach((stop) => stop())
    // One that only reads leaves the questions of the program for another to answer.
    const unseen = !this.options.readOnly && this.options.claimUnseen()
    const result = await api.attach(id)
    if (this.disposed) return
    if (result.ok) {
      this.stream.start(result.value, unseen)
      this.release()
      return
    }
    this.held = ''
    // The next fit tries again, without repeating the message.
    this.stopOutput()
    this.stopOutput = undefined
    const isFirst = !this.attachFailed
    this.attachFailed = true
    if (isFirst) onRefused(result.message)
  }

  private hold(key: string): void {
    if (this.options.readOnly) return
    if (this.stopOutput && !this.stream.acceptsInput && !this.exited) this.held += key
  }

  private release(): void {
    if (!this.stream.acceptsInput || this.held === '') return
    this.options.api.input(this.options.id, this.held)
    this.held = ''
  }

  /** Whether xterm.js should go on with the key. Called for every event of it. */
  private handleKey(event: KeyboardEvent): boolean {
    const { api, readOnly } = this.options
    // A program could want it, but here there is none to take it.
    if (readOnly && event.key === 'Tab') return false
    const action = keymap(event, api.platform, this.terminal.hasSelection())
    if (!action || (action.type === 'newline' && (this.kind === 'shell' || this.kind === 'service'))) return true
    if (event.type !== 'keydown') return false
    event.preventDefault()
    if (action.type === 'copy') api.copy(this.terminal.getSelection())
    if (action.type === 'newline') {
      this.hold('\x1b\r')
      this.terminal.input('\x1b\r')
    }
    if (action.type === 'paste' && !event.repeat) this.pasteClipboard()
    return false
  }

  /** A program that follows the mouse would take the right button, and the selection with it. */
  private readonly handleMouseDown = (event: MouseEvent): void => {
    if (event.button !== 2 || this.terminal.modes.mouseTrackingMode === 'none') return
    event.preventDefault()
    event.stopPropagation()
  }

  private readonly handleContextMenu = (event: MouseEvent): void => {
    event.preventDefault()
    const { textarea, cols } = this.terminal
    if (!textarea) return
    const selection = this.terminal.getSelection()
    const column = this.terminal.getSelectionPosition()?.start.x ?? 0
    this.options.onMenu({
      opener: textarea,
      left: event.clientX,
      top: event.clientY,
      selection,
      cleaned: selection === '' ? '' : cleanCopy(selection, column, cols),
      link: this.link,
      canPaste: !this.options.readOnly && !this.exited
    })
  }

  private readonly handlePaste = (event: ClipboardEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    this.paste(event.clipboardData?.getData('text/plain') ?? '')
  }

  private paste(text: string): void {
    if (this.disposed || this.options.readOnly || text === '') return
    if (isTooLarge(text)) {
      this.options.onError('O texto é grande demais para colar. O limite é de 8 MB.')
      return
    }
    // Pasted text cannot carry sequences, such as the one that ends a bracketed paste.
    this.terminal.paste(text.replaceAll('\x1b', '\u241b'))
  }
}
