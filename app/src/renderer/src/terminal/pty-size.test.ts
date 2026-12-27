import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtySize } from './pty-size'

describe('PtySize', () => {
  let sent: [number, number][]
  let size: PtySize

  beforeEach(() => {
    vi.useFakeTimers()
    sent = []
    size = new PtySize((cols, rows) => sent.push([cols, rows]))
  })

  afterEach(() => {
    size.dispose()
    vi.useRealTimers()
  })

  it('sends a size only when it changes', () => {
    size.fit(100, 30)
    size.fit(100, 30)
    size.fit(90, 30)
    expect(sent).toEqual([
      [100, 30],
      [90, 30]
    ])
  })

  it('repaints with one row less, and the right size after the program had time to see it', () => {
    size.fit(100, 30)
    size.repaint()
    expect(sent).toEqual([
      [100, 30],
      [100, 29]
    ])
    vi.advanceTimersByTime(50)
    expect(sent).toHaveLength(2)
    vi.runAllTimers()
    expect(sent.at(-1)).toEqual([100, 30])
    expect(sent).toHaveLength(3)
  })

  it('ends a repaint with the size of a pane that changed meanwhile', () => {
    size.fit(100, 30)
    size.repaint()
    size.fit(80, 20)
    expect(sent.at(-1)).toEqual([100, 29])
    vi.runAllTimers()
    expect(sent.slice(2)).toEqual([[80, 20]])
  })

  it('has no row to spare in a single one, and takes one more', () => {
    size.fit(100, 1)
    size.repaint()
    expect(sent.at(-1)).toEqual([100, 2])
  })

  it('leaves the right size behind if it is disposed of halfway', () => {
    size.fit(100, 30)
    size.repaint()
    size.dispose()
    expect(sent.at(-1)).toEqual([100, 30])
    expect(vi.getTimerCount()).toBe(0)
    size.dispose()
    expect(sent).toHaveLength(3)
  })

  it('does not repaint before there is a size', () => {
    size.repaint()
    expect(sent).toEqual([])
  })
})
