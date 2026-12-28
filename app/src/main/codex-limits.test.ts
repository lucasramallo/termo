import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexLimits } from '../shared/api'
import type { AgentStatus, LimitWindow, Session } from '../shared/protocol'
import { CodexLimitsReader, type CodexReading, codexReading } from './codex-limits'

describe('codexReading', () => {
  const primary = { usedPercent: 22, windowDurationMins: 10080, resetsAt: 1_800_000_000 }
  const week = { kind: 'primary', minutes: 10080, percentUsed: 22, resetsAt: 1_800_000_000_000 }

  it('takes only the windows that the plan has', () => {
    const windows = (rateLimits: object) => codexReading({ result: { rateLimits } })
    expect(windows({ primary, secondary: null })).toEqual({ status: 'read', windows: [week] })
    expect(windows({ primary: null, credits: {} })).toEqual({ status: 'read', windows: [] })
  })

  it('takes the limits of Codex itself among several', () => {
    const other = { primary: { ...primary, usedPercent: 90 } }
    const both = { codex_other: other, codex: { primary } }
    expect(codexReading({ result: { rateLimits: other, rateLimitsByLimitId: both } })).toEqual({
      status: 'read',
      windows: [week]
    })
    expect(codexReading({ result: { rateLimits: { primary }, rateLimitsByLimitId: { codex_other: other } } })).toEqual({
      status: 'read',
      windows: [week]
    })
  })

  it('makes up nothing for what is missing or strange', () => {
    const odd = { usedPercent: 5, windowDurationMins: 0, resetsAt: 'soon' }
    expect(codexReading({ result: { rateLimits: { primary: odd, secondary: { windowDurationMins: 300 } } } })).toEqual({
      status: 'read',
      windows: [{ kind: 'primary', minutes: null, percentUsed: 5, resetsAt: null }]
    })
    for (const answer of [undefined, {}, { result: null }, { result: {} }, { error: 'x' }, { error: {} }]) {
      expect(codexReading(answer)).toEqual({ status: 'failed' })
    }
  })

  it('tells a refusal from a failure by the code alone', () => {
    const status = (code: number) => codexReading({ error: { code, message: 'x' } }).status
    expect([-32600, -32601, -32603, -32001].map(status)).toEqual(['unavailable', 'unavailable', 'failed', 'failed'])
  })
})

describe('CodexLimitsReader', () => {
  const windows: LimitWindow[] = [{ kind: 'primary', minutes: 300, percentUsed: 10, resetsAt: null }]
  const read: CodexReading = { status: 'read', windows }

  let answers: ((reading: CodexReading) => void)[]
  let changes: CodexLimits[]
  let reader: CodexLimitsReader

  beforeEach(() => {
    vi.useFakeTimers({ now: 1000 })
    answers = []
    changes = []
    reader = new CodexLimitsReader({
      read: () => new Promise((resolve) => answers.push(resolve)),
      onChange: (limits) => void changes.push(limits)
    })
  })
  afterEach(() => vi.useRealTimers())

  const answer = async (reading: CodexReading) => {
    answers.at(-1)!(reading)
    await vi.advanceTimersByTimeAsync(0)
  }
  const update = (id: number, status: AgentStatus, name: 'claude' | 'codex' = 'codex') =>
    reader.receive({
      event: 'session.updated',
      data: { id, status: 'running', agent: { name, status, since: 1, detail: null } } as Session
    })

  it('keeps the last limits, with their time, through what goes wrong', async () => {
    expect(reader.current).toEqual({ status: 'unread', limits: null })
    reader.refresh()
    await answer(read)
    const limits = { agent: 'codex', windows, readAt: 1000 }
    expect(reader.current).toEqual({ status: 'read', limits })
    await vi.advanceTimersByTimeAsync(60_000)
    reader.refresh()
    await answer({ status: 'failed' })
    expect(reader.current).toEqual({ status: 'failed', limits })
    expect(changes.map(({ status }) => status)).toEqual(['read', 'failed'])
  })

  it.each(['unavailable', 'off'] as const)('drops them when they may be of another login: %s', async (status) => {
    reader.refresh()
    await answer(read)
    for (const now of [status, 'failed'] as const) {
      await vi.advanceTimersByTimeAsync(60_000)
      reader.refresh()
      await answer({ status: now })
      expect(reader.current).toEqual({ status: now, limits: null })
    }
  })

  it('forgets them as soon as the plugin is removed, also those on their way', async () => {
    reader.refresh()
    await answer(read)
    await vi.advanceTimersByTimeAsync(60_000)
    reader.refresh()
    reader.pluginChanged('remove', true)
    expect(changes.at(-1)).toEqual({ status: 'off', limits: null })
    await answer(read)
    expect(reader.current).toEqual({ status: 'off', limits: null })
    expect(changes).toHaveLength(2)
  })

  it('does not read what was asked for before the plugin was removed', async () => {
    reader.refresh()
    await answer(read)
    reader.refresh()
    reader.pluginChanged('remove', true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(answers).toHaveLength(1)
  })

  it('reads once the plugin is there, a minute after the last reading at least', async () => {
    reader.refresh()
    await answer({ status: 'off' })
    await vi.advanceTimersByTimeAsync(20_000)
    reader.pluginChanged('install', true)
    expect(changes.at(-1)).toEqual({ status: 'unread', limits: null })
    await vi.advanceTimersByTimeAsync(39_999)
    expect(answers).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(answers).toHaveLength(2)
    await answer(read)
    expect(reader.current.status).toBe('read')
  })

  it('keeps what it has when the plugin is updated, and asks when a change did not work', async () => {
    reader.refresh()
    await answer(read)
    for (const [change, worked] of [['install', true], ['remove', false], ['install', false]] as const) {
      const before = answers.length
      reader.pluginChanged(change, worked)
      expect(reader.current.status).toBe('read')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(answers).toHaveLength(before + 1)
      await answer(read)
    }
  })

  it('reads for the window only while it is in sight, or when it is again', async () => {
    reader.hide(true)
    reader.refreshInSight()
    reader.refreshInSight()
    expect(answers).toHaveLength(0)
    reader.hide(false)
    expect(answers).toHaveLength(1)
    await answer(read)
    await vi.advanceTimersByTimeAsync(60_000)
    reader.hide(true)
    reader.hide(false)
    expect(answers).toHaveLength(1)
    reader.refreshInSight()
    expect(answers).toHaveLength(2)
  })

  it('reads at most once a minute, and what is asked for sooner waits', async () => {
    reader.refresh()
    await answer(read)
    reader.refresh()
    reader.refresh()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(answers).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(answers).toHaveLength(2)
    await answer(read)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(answers).toHaveLength(2)
  })

  it('never reads twice at once', async () => {
    reader.refresh()
    await vi.advanceTimersByTimeAsync(120_000)
    reader.refresh()
    expect(answers).toHaveLength(1)
    await answer(read)
    reader.refresh()
    expect(answers).toHaveLength(2)
  })

  it('goes on after a reading that breaks', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = new CodexLimitsReader({
      read: () => Promise.reject(new Error('x')),
      onChange: (limits) => void changes.push(limits)
    })
    broken.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(changes).toEqual([{ status: 'failed', limits: null }])
    expect(log).toHaveBeenCalledOnce()
    log.mockRestore()
  })

  it('reads when a Codex finishes, once for each time', async () => {
    const readings = async (act: () => void) => {
      const before = answers.length
      act()
      await vi.advanceTimersByTimeAsync(60_000)
      if (answers.length > before) await answer(read)
      await vi.advanceTimersByTimeAsync(60_000)
      return answers.length - before
    }
    expect(await readings(() => update(1, 'working'))).toBe(0)
    expect(await readings(() => update(2, 'done', 'claude'))).toBe(0)
    expect(await readings(() => update(1, 'done'))).toBe(1)
    // Something else changed, such as the title.
    expect(await readings(() => update(1, 'done'))).toBe(0)
    update(1, 'working')
    expect(await readings(() => update(1, 'failed'))).toBe(1)
    // Another engine, or another session, with the same id.
    reader.forget()
    expect(await readings(() => update(1, 'done'))).toBe(1)
    reader.receive({ event: 'session.closed', data: { id: 1 } })
    expect(await readings(() => update(1, 'done'))).toBe(1)
  })
})
