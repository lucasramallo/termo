// Stands in for xterm.js and its addons, which need a browser that draws.
// Import it before anything that imports them.

import { vi } from 'vitest'

export class FakeTerminal {
  /** The ones not disposed of, in the order they were created. */
  static live: FakeTerminal[] = []

  cols = 80
  rows = 24
  textarea: HTMLTextAreaElement | undefined
  selection = ''
  readonly unicode = { activeVersion: '6' }
  readonly modes = { sendFocusMode: false, mouseTrackingMode: 'none' }
  /** Where the selection starts. */
  selectionColumn = 0
  readonly pasted: string[] = []
  /** Everything written, processed or not. */
  written = ''
  private readonly pending: { text: string; done: () => void }[] = []
  private onKeyListener = (_: { key: string }) => {}
  private onDataListener = (_: string) => {}
  private onBinaryListener = (_: string) => {}
  /** Draws, as after a change of the scale. */
  render = () => {}
  private keyHandler = (_: KeyboardEvent) => true

  constructor(public options: Record<string, unknown>) {
    FakeTerminal.live.push(this)
  }

  open(container: HTMLElement): void {
    this.textarea = document.createElement('textarea')
    // What reaches the program, as far as these tests need.
    for (const type of ['keydown', 'keypress', 'keyup'] as const) {
      this.textarea.addEventListener(type, (event) => {
        if (!this.keyHandler(event)) return
        if (type === 'keydown') this.onKeyListener({ key: event.key })
        this.onDataListener(event.key)
      })
    }
    for (const type of ['focus', 'blur'] as const) {
      this.textarea.addEventListener(type, () => {
        if (this.modes.sendFocusMode) this.reportFocus(type === 'focus')
      })
    }
    container.append(this.textarea)
  }

  private reportFocus(focused: boolean): void {
    if (!this.options['disableStdin']) this.onDataListener(focused ? '\x1b[I' : '\x1b[O')
  }

  write(data: Uint8Array, done: () => void): void {
    const text = new TextDecoder().decode(data)
    this.written += text
    this.pending.push({ text, done })
  }

  /** Processes what was written, or its first pieces. Like xterm.js, tells the focus when asked to. */
  process(count = Infinity): void {
    for (const { text, done } of this.pending.splice(0, count)) {
      for (const [sequence] of text.matchAll(/\x1b\[\?1004[hl]|\x1bc/g)) {
        this.modes.sendFocusMode = sequence.endsWith('h')
        if (this.modes.sendFocusMode) this.reportFocus(document.activeElement === this.textarea)
      }
      done()
    }
  }

  /** Told before the data, and also when there is nobody to type to. */
  onKey(listener: (event: { key: string }) => void): void {
    this.onKeyListener = listener
  }

  onData(listener: (data: string) => void): void {
    this.onDataListener = listener
  }

  onBinary(listener: (data: string) => void): void {
    this.onBinaryListener = listener
  }

  onRender(listener: () => void): void {
    this.render = listener
  }

  /** As an answer to a query, or a mouse report. */
  say(data: string, binary = false): void {
    if (binary) this.onBinaryListener(data)
    else this.onDataListener(data)
  }

  input(data: string): void {
    if (!this.options['disableStdin']) this.onDataListener(data)
  }

  paste(data: string): void {
    this.pasted.push(data)
  }

  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
    this.keyHandler = handler
  }

  loadAddon(addon: { activate?: (terminal: FakeTerminal) => void }): void {
    addon.activate?.(this)
  }

  hasSelection(): boolean {
    return this.selection !== ''
  }

  getSelection(): string {
    return this.selection
  }

  getSelectionPosition() {
    return this.hasSelection() ? { start: { x: this.selectionColumn, y: 0 } } : undefined
  }

  selectAll(): void {
    this.selection = this.written
  }

  focus(): void {
    this.textarea?.focus()
  }

  dispose(): void {
    this.textarea?.remove()
    FakeTerminal.live = FakeTerminal.live.filter((other) => other !== this)
  }
}

/** Size of every container, in cells of one pixel; zero as in a hidden pane. */
export const layout = { width: 100, height: 30 }

const observers = new Set<() => void>()

/** After changing `layout`. */
export function notifyResize(): void {
  for (const callback of observers) callback()
}

class FakeResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe(): void {
    observers.add(this.callback)
  }
  disconnect(): void {
    observers.delete(this.callback)
  }
}

class FitAddon {
  private terminal: FakeTerminal | undefined
  activate(terminal: FakeTerminal): void {
    this.terminal = terminal
  }
  fit(): void {
    Object.assign(this.terminal!, { cols: layout.width, rows: layout.height })
  }
}

export let openLink: (event: Partial<MouseEvent>, url: string) => void = () => {}

export const webgl = { available: true, live: 0, loseContext: () => {} }

class WebglAddon {
  activate(): void {
    if (!webgl.available) throw new Error('WebGL2 not supported')
    webgl.live += 1
    this.dispose = () => void (webgl.live -= 1)
  }
  onContextLoss(listener: () => void): void {
    webgl.loseContext = listener
  }
  dispose(): void {}
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }))
vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    constructor(handler: typeof openLink) {
      openLink = handler
    }
  }
}))

if (typeof document !== 'undefined') {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Object.defineProperty(document, 'fonts', { value: [], configurable: true })
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { get: () => layout.width, configurable: true },
    clientHeight: { get: () => layout.height, configurable: true }
  })
}
