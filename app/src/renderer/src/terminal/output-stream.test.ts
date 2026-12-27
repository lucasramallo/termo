import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OutputStream } from './output-stream'

const KIB = 1024
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)

describe('OutputStream', () => {
  /** What reached the screen, in order, with the callbacks still to be called. */
  let shown: { data: string; done: () => void }[]
  let acks: number[]
  let replayed: number
  /** How many bytes were on screen each time it caught up. */
  let caughtUp: number[]
  let processed: number
  let stream: OutputStream

  /** The screen processes what is waiting. */
  const process = (count = Infinity) => {
    for (const { data, done } of shown.splice(0, count)) {
      processed += data.length
      done()
    }
  }
  const waiting = () => shown.map(({ data }) => data)

  beforeEach(() => {
    vi.useFakeTimers()
    shown = []
    acks = []
    replayed = 0
    caughtUp = []
    processed = 0
    stream = new OutputStream({
      write: (data, done) => shown.push({ data: text(data), done }),
      reset: (prelude, done) => shown.push({ data: `<reset>${prelude}`, done }),
      ack: (offset) => acks.push(offset),
      onReplayed: () => (replayed += 1),
      onCaughtUp: () => caughtUp.push(processed)
    })
  })

  afterEach(() => {
    stream.dispose()
    vi.useRealTimers()
  })

  it('keeps the output that comes before the reply to the attach', () => {
    stream.receive(10, bytes('abc'))
    stream.receive(13, bytes('defgh'))
    expect(waiting()).toEqual([])
    stream.start({ replayStart: 10, replayEnd: 16, prelude: '' })
    expect(waiting()).toEqual(['abc', 'def', 'gh'])
    process()
    expect(stream.acceptsInput).toBe(true)
    expect(replayed).toBe(1)
    expect(acks.at(-1)).toBe(16)
    stream.receive(18, bytes('i'))
    expect(waiting()).toEqual(['i'])
  })

  it('leaves out what is still coming from the attach before', () => {
    stream.receive(40, bytes('old'))
    stream.receive(10, bytes('abc'))
    stream.skip(20, '<modes>')
    stream.receive(20, bytes('new'))
    stream.start({ replayStart: 10, replayEnd: 13, prelude: '' })
    expect(waiting()).toEqual(['abc', '<reset><modes>', 'new'])
  })

  it('ignores_input_during_replay', () => {
    expect(stream.acceptsInput).toBe(false)
    stream.start({ replayStart: 10, replayEnd: 16 })
    stream.receive(10, bytes('abc'))
    stream.receive(13, bytes('def'))
    process(1)
    expect(stream.acceptsInput).toBe(false)
    expect(replayed).toBe(0)
    process()
    expect(stream.acceptsInput).toBe(true)
    expect(replayed).toBe(1)
  })

  it('accepts input again before the live output of the same frame', () => {
    stream.start({ replayStart: 0, replayEnd: 3 })
    stream.receive(0, bytes('oldnew'))
    expect(waiting()).toEqual(['old', 'new'])
    process(1)
    expect(stream.acceptsInput).toBe(true)
  })

  it('has nothing to wait for in an empty replay', () => {
    stream.start({ replayStart: 7, replayEnd: 7 })
    expect(stream.acceptsInput).toBe(true)
    expect(replayed).toBe(0)
    stream.receive(7, bytes('a'))
    expect(waiting()).toEqual(['a'])
  })

  it('leaves out what comes before the start, which belongs to another attach', () => {
    stream.receive(7, bytes('old'))
    stream.start({ replayStart: 0, replayEnd: 3 })
    stream.receive(0, bytes('new'))
    expect(waiting()).toEqual(['new'])
  })

  it('resets_on_gap', () => {
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.receive(0, bytes('abc'))
    stream.receive(5, bytes('fgh'))
    stream.receive(8, bytes('i'))
    expect(waiting()).toEqual(['abc', '<reset>', 'fgh', 'i'])
    process()
    expect(stream.acceptsInput).toBe(true)
    vi.runAllTimers()
    expect(acks).toEqual([9])
    // Counted from the offsets of the engine, lost bytes included.
    stream.receive(9, new Uint8Array(128 * KIB))
    process()
    expect(acks).toEqual([9, 9 + 128 * KIB])
  })

  it('sets the modes before the replay, without counting them', () => {
    stream.start({ replayStart: 10, replayEnd: 13, prelude: '\x1b[?2004h' })
    stream.receive(10, bytes('abc'))
    expect(waiting()).toEqual(['\x1b[?2004h', 'abc'])
    process(1)
    expect([stream.acceptsInput, replayed, acks]).toEqual([false, 0, []])
    process()
    expect([stream.acceptsInput, replayed, acks]).toEqual([true, 1, [13]])
  })

  it('resets to the modes of where the engine skipped to', () => {
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.receive(0, bytes('abc'))
    stream.skip(7, '\x1b[?1h')
    stream.receive(7, bytes('hi'))
    expect(waiting()).toEqual(['abc', '<reset>\x1b[?1h', 'hi'])
    process()
    vi.runAllTimers()
    expect(acks).toEqual([9])
    // Of another attach, or already past.
    stream.skip(5, '')
    expect(waiting()).toEqual([])
  })

  it('leaves out a skip from before the start', () => {
    stream.skip(7, '')
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.receive(0, bytes('a'))
    expect(waiting()).toEqual(['a'])
  })

  it('accepts answers from the start in a session nobody has seen', () => {
    stream.start({ replayStart: 0, replayEnd: 3 }, true)
    expect(stream.acceptsInput).toBe(true)
    stream.receive(0, bytes('abc'))
    process()
    // The program repaints all the same.
    expect([replayed, acks]).toEqual([1, [3]])
    stream.receive(3, bytes('d'))
    process()
    expect(replayed).toBe(1)
  })

  it('ignores answers if the beginning of a new session was dropped', () => {
    stream.start({ replayStart: 1, replayEnd: 3 }, true)
    expect(stream.acceptsInput).toBe(false)
  })

  it('ends the replay in a gap that goes past it, before what follows', () => {
    stream.start({ replayStart: 0, replayEnd: 4 })
    stream.receive(0, bytes('ab'))
    stream.receive(6, bytes('live'))
    process(1)
    expect(stream.acceptsInput).toBe(false)
    process(1)
    expect(waiting()).toEqual(['live'])
    expect(stream.acceptsInput).toBe(true)
    expect(replayed).toBe(1)
  })

  it('goes on ignoring input after a gap within the replay', () => {
    stream.start({ replayStart: 0, replayEnd: 9 })
    stream.receive(3, bytes('def'))
    process()
    expect(stream.acceptsInput).toBe(false)
    stream.receive(6, bytes('ghi'))
    process()
    expect(stream.acceptsInput).toBe(true)
  })

  it('catches up at the end of the replay, once', () => {
    stream.start({ replayStart: 10, replayEnd: 16, prelude: '<p>' })
    stream.receive(10, bytes('abc'))
    process()
    expect([stream.isCaughtUp, caughtUp]).toEqual([false, []])
    stream.receive(13, bytes('def'))
    process()
    expect([stream.isCaughtUp, caughtUp]).toEqual([true, [9]])
    stream.receive(16, bytes('live'))
    process()
    expect(caughtUp).toEqual([9])
  })

  it('catches up after the live output that came with the replay', () => {
    // Even if what answers the replay is let through.
    stream.start({ replayStart: 0, replayEnd: 3 }, true)
    stream.receive(0, bytes('oldnew'))
    process(1)
    expect([stream.acceptsInput, stream.isCaughtUp]).toEqual([true, false])
    process()
    expect(caughtUp).toEqual([6])
  })

  it('has caught up from the start without a replay, but for the modes', () => {
    stream.start({ replayStart: 7, replayEnd: 7 })
    expect([stream.isCaughtUp, caughtUp]).toEqual([true, [0]])
    stream.start({ replayStart: 7, replayEnd: 7, prelude: '<p>' })
    expect(stream.isCaughtUp).toBe(false)
    process()
    expect(caughtUp).toEqual([0, 3])
  })

  it('catches up again after a gap, with the output that follows it', () => {
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.skip(7, '<p>')
    expect(stream.isCaughtUp).toBe(false)
    process()
    // The modes there may be long gone.
    expect(stream.isCaughtUp).toBe(false)
    stream.receive(7, bytes('hi'))
    process()
    expect([stream.isCaughtUp, caughtUp.length]).toEqual([true, 2])
  })

  it('drops_overlap', () => {
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.receive(0, bytes('abcd'))
    stream.receive(2, bytes('cdef'))
    stream.receive(1, bytes('bcd'))
    stream.receive(6, bytes('g'))
    expect(waiting()).toEqual(['abcd', 'ef', 'g'])
  })

  it('acks_every_128k', () => {
    stream.start({ replayStart: 100, replayEnd: 100 })
    const block = new Uint8Array(64 * KIB)
    for (let index = 0; index < 5; index += 1) stream.receive(100 + index * block.length, block)
    expect(acks).toEqual([])
    process(1)
    expect(acks).toEqual([])
    process(1)
    expect(acks).toEqual([100 + 128 * KIB])
    process()
    expect(acks).toEqual([100 + 128 * KIB, 100 + 256 * KIB])
  })

  it('acks what remains when it goes quiet, once', () => {
    stream.start({ replayStart: 0, replayEnd: 0 })
    stream.receive(0, bytes('abc'))
    process()
    expect(acks).toEqual([])
    vi.runAllTimers()
    expect(acks).toEqual([3])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('acks_final_replay', () => {
    const block = new Uint8Array(64 * KIB)
    const end = 3 * block.length
    stream.start({ replayStart: 0, replayEnd: end })
    for (let offset = 0; offset < end; offset += block.length) stream.receive(offset, block)
    process()
    expect(acks).toEqual([128 * KIB, end])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does nothing after being disposed of', () => {
    stream.start({ replayStart: 0, replayEnd: 3 })
    stream.receive(0, bytes('abc'))
    stream.dispose()
    process()
    stream.receive(3, bytes('def'))
    expect(waiting()).toEqual([])
    expect([acks, replayed, stream.acceptsInput]).toEqual([[], 0, false])
    expect([stream.isCaughtUp, caughtUp]).toEqual([false, []])
    expect(vi.getTimerCount()).toBe(0)
  })
})
