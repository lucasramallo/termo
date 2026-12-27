// The output of one attach, from the replay of the history to the live end.
// Offsets are positions in everything the session ever wrote.

/** The engine stops at 1 MiB without an answer. */
const ACK_BYTES = 128 * 1024
/** For what is left when the output stops. */
const ACK_DELAY_MS = 100

export interface StreamTarget {
  /** Takes its place in the queue of the screen; `done` is called once it is processed. */
  write(data: Uint8Array, done: () => void): void
  /** Clears the screen, in the same queue as `write`. */
  reset(done: () => void): void
  /** Everything before `offset` was processed. */
  ack(offset: number): void
  /** The history is all on screen. Not called if there was none. */
  onReplayed(): void
}

export class OutputStream {
  /**
   * Whether what the terminal has to say goes to the program. Not during the
   * replay: its answers to old queries would be typed into the shell.
   */
  acceptsInput = false

  private started = false
  private disposed = false
  private replayEnd = 0
  /** Offset of the next byte to be received. */
  private expected = 0
  private processed = 0
  private acked = 0
  private ackTimer: ReturnType<typeof setTimeout> | undefined
  private readonly target: StreamTarget

  constructor(target: StreamTarget) {
    this.target = target
  }

  /** With the reply to the attach. What was received before is not of this attach. */
  start({ replayStart, replayEnd }: { replayStart: number; replayEnd: number }): void {
    if (this.disposed) return
    this.started = true
    this.expected = this.processed = this.acked = replayStart
    this.replayEnd = replayEnd
    this.acceptsInput = replayStart === replayEnd
  }

  receive(offset: number, data: Uint8Array): void {
    if (!this.started || this.disposed) return
    if (offset > this.expected) {
      this.expected = offset
      this.target.reset(() => this.advance(offset))
    }
    const fresh = data.subarray(this.expected - offset)
    // The live output after the replay goes apart, so that its queries are answered.
    const old = Math.max(0, this.replayEnd - this.expected)
    this.write(fresh.subarray(0, old))
    this.write(fresh.subarray(old))
  }

  dispose(): void {
    this.disposed = true
    this.acceptsInput = false
    clearTimeout(this.ackTimer)
  }

  private write(data: Uint8Array): void {
    if (data.length === 0) return
    this.expected += data.length
    const end = this.expected
    this.target.write(data, () => this.advance(end))
  }

  private advance(offset: number): void {
    if (this.disposed) return
    this.processed = offset
    const replayed = !this.acceptsInput && offset >= this.replayEnd
    if (replayed || offset - this.acked >= ACK_BYTES) this.ack()
    else this.ackTimer ??= setTimeout(() => this.ack(), ACK_DELAY_MS)
    if (replayed) {
      this.acceptsInput = true
      this.target.onReplayed()
    }
  }

  private ack(): void {
    clearTimeout(this.ackTimer)
    this.ackTimer = undefined
    if (this.processed === this.acked) return
    this.acked = this.processed
    this.target.ack(this.acked)
  }
}
