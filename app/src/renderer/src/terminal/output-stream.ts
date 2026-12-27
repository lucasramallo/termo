// The output of one attach, from the replay of the history to the live end.
// Offsets are positions in everything the session ever wrote.

import type { Replay } from '../../../shared/api'

/** The engine stops at 1 MiB without an answer. */
const ACK_BYTES = 128 * 1024
/** For what is left when the output stops. */
const ACK_DELAY_MS = 100

export interface StreamTarget {
  /** Takes its place in the queue of the screen; `done` is called once it is processed. */
  write(data: Uint8Array, done: () => void): void
  /** Clears the screen and sets the modes of `prelude`, in the same queue as `write`. */
  reset(prelude: string, done: () => void): void
  /** Everything before `offset` was processed. */
  ack(offset: number): void
  /** The history is all on screen. Not called if there was none. */
  onReplayed(): void
  /**
   * All that was received is on screen, for the first time since the start or
   * since a gap. The modes are then those of the program, not of its past.
   */
  onCaughtUp(): void
}

export class OutputStream {
  /**
   * Whether what the terminal has to say goes to the program. Not during the
   * replay of what was seen before: the queries in it were answered then, and
   * the program would take another answer for typing.
   */
  acceptsInput = false
  /** See `onCaughtUp`. */
  isCaughtUp = false

  private started = false
  /** What came before the start, which may overtake the reply to the attach. */
  private early: { offset: number; take: () => void }[] = []
  private disposed = false
  private replaying = false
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

  /**
   * With the reply to the attach. The output of this attach begins exactly at
   * `replayStart`: what was received before that is of an older one.
   * If nobody has seen the session, its queries are still to be answered.
   */
  start({ replayStart, replayEnd, prelude }: Replay, unseen = false): void {
    if (this.disposed) return
    this.started = true
    this.expected = this.processed = this.acked = replayStart
    this.replayEnd = replayEnd
    this.replaying = replayStart < replayEnd
    this.acceptsInput = !this.replaying || (unseen && replayStart === 0)
    this.isCaughtUp = false
    if (prelude) this.target.write(new TextEncoder().encode(prelude), () => this.catchUp())
    else this.catchUp()
    const early = this.early
    this.early = []
    const first = early.findLastIndex(({ offset }) => offset === replayStart)
    if (first >= 0) for (const { take } of early.slice(first)) take()
  }

  /** The engine dropped what comes before `offset`, where `prelude` sets the modes. */
  skip(offset: number, prelude: string): void {
    if (this.disposed) return
    if (!this.started) {
      this.early.push({ offset, take: () => this.skip(offset, prelude) })
      return
    }
    if (offset <= this.expected) return
    this.expected = offset
    this.isCaughtUp = false
    // Not caught up by itself: the output from `offset` on comes right behind.
    this.target.reset(prelude, () => this.advance(offset))
  }

  receive(offset: number, data: Uint8Array): void {
    if (this.disposed) return
    if (!this.started) {
      this.early.push({ offset, take: () => this.receive(offset, data) })
      return
    }
    // An engine from before an update does not tell that it skipped.
    this.skip(offset, '')
    const fresh = data.subarray(this.expected - offset)
    // The live output after the replay goes apart, so that its queries are answered.
    const old = Math.max(0, this.replayEnd - this.expected)
    this.write(fresh.subarray(0, old))
    this.write(fresh.subarray(old))
  }

  dispose(): void {
    this.disposed = true
    this.early = []
    this.acceptsInput = false
    this.isCaughtUp = false
    clearTimeout(this.ackTimer)
  }

  private write(data: Uint8Array): void {
    if (data.length === 0) return
    this.expected += data.length
    const end = this.expected
    this.target.write(data, () => {
      this.advance(end)
      this.catchUp()
    })
  }

  private catchUp(): void {
    if (this.disposed || this.replaying || this.isCaughtUp || this.processed !== this.expected) return
    this.isCaughtUp = true
    this.target.onCaughtUp()
  }

  private advance(offset: number): void {
    if (this.disposed) return
    this.processed = offset
    const replayed = this.replaying && offset >= this.replayEnd
    if (replayed || offset - this.acked >= ACK_BYTES) this.ack()
    else this.ackTimer ??= setTimeout(() => this.ack(), ACK_DELAY_MS)
    if (replayed) {
      this.replaying = false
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
