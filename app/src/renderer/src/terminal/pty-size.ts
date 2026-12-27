// The size told to the program in a terminal.

/** Long enough for the program to see both sizes of a repaint, and not only the last. */
const REPAINT_MS = 100

export class PtySize {
  private fitted: { cols: number; rows: number } | undefined
  private sent = ''
  private repaintTimer: ReturnType<typeof setTimeout> | undefined
  private readonly send: (cols: number, rows: number) => void

  constructor(send: (cols: number, rows: number) => void) {
    this.send = send
  }

  /** What fits in the pane now. */
  fit(cols: number, rows: number): void {
    this.fitted = { cols, rows }
    if (this.repaintTimer === undefined) this.update(cols, rows)
  }

  /** Makes the program draw everything again: they only do it when the size changes. */
  repaint(): void {
    if (!this.fitted || this.repaintTimer !== undefined) return
    const { cols, rows } = this.fitted
    this.update(cols, rows > 1 ? rows - 1 : 2)
    this.repaintTimer = setTimeout(() => this.settle(), REPAINT_MS)
  }

  dispose(): void {
    this.settle()
  }

  private settle(): void {
    if (this.repaintTimer === undefined) return
    clearTimeout(this.repaintTimer)
    this.repaintTimer = undefined
    this.update(this.fitted!.cols, this.fitted!.rows)
  }

  private update(cols: number, rows: number): void {
    const size = `${cols}x${rows}`
    if (size === this.sent) return
    this.sent = size
    this.send(cols, rows)
  }
}
