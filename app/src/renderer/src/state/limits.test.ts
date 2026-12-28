import { describe, expect, it } from 'vitest'
import type { AgentLimits, LimitWindow } from '../../../shared/api'
import { ageLabel, currentWindows, highestLimit, nextRenewal, renewalLabel, windowName } from './limits'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A Monday, in the time zone of whoever runs the tests. */
const now = new Date(2026, 11, 28, 15, 0).getTime()
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()

const limit = (percentUsed: number, more: Partial<LimitWindow> = {}): LimitWindow => ({
  minutes: 300,
  kind: 'five_hour',
  percentUsed,
  resetsAt: now + HOUR,
  ...more
})
const of = (agent: 'claude' | 'codex', ...windows: LimitWindow[]): AgentLimits => ({ agent, windows, readAt: now })

it.each([
  [300, 'primary', '5 horas'],
  [299, 'primary', '5 horas'],
  [286, 'primary', '5 horas'],
  [10080, 'secondary', 'Semana'],
  [10079, 'secondary', 'Semana'],
  [9600, 'secondary', 'Semana'],
  [45, 'primary', '45 minutos'],
  [60, 'primary', '1 hora'],
  [180, 'primary', '3 horas'],
  [1440, 'primary', '1 dia'],
  [43200, 'primary', '30 dias'],
  [null, 'five_hour', '5 horas'],
  [null, 'seven_day', 'Semana'],
  [null, 'seven_day_opus', 'Semana, Opus'],
  [null, 'spend_limit', 'Limite de gasto'],
  [null, 'primary', 'Outro limite'],
  [null, 'other', 'Outro limite']
])('calls a window of %s minutes and kind %s %s', (minutes, kind, name) => {
  expect(windowName({ minutes, kind })).toBe(name)
})

it('says when a window renews as a person would', () => {
  expect(renewalLabel(at(28, 18), now)).toBe('renova às 18:00')
  expect(renewalLabel(at(28, 23, 59), now)).toBe('renova às 23:59')
  expect(renewalLabel(at(29, 0), now)).toBe('renova amanhã, 00:00')
  expect(renewalLabel(at(29, 9), now)).toBe('renova amanhã, 09:00')
  expect(renewalLabel(at(30, 9), now)).toBe('renova qua, 09:00')
  // Sunday, six days away.
  expect(renewalLabel(at(34, 9, 5), now)).toBe('renova dom, 09:05')
  // Monday again: the day of the week would be today.
  expect(renewalLabel(at(35, 9), now)).toBe('renova em 04/01')
  expect(renewalLabel(at(60, 9), now)).toBe('renova em 29/01')
})

it('tells the age only of what is old', () => {
  const age = (ms: number) => ageLabel(now - ms, now)
  expect([age(-5000), age(0), age(10 * MINUTE)]).toEqual([null, null, null])
  expect(age(11 * MINUTE)).toBe('lido há 11 min')
  expect(age(3.5 * HOUR)).toBe('lido há 3 h')
  expect([age(25 * HOUR), age(50 * HOUR)]).toEqual(['lido há 1 dia', 'lido há 2 dias'])
})

describe('renewing', () => {
  it('takes out what is from before', () => {
    const renewed = limit(90, { resetsAt: now })
    const week = limit(50, { minutes: 10080, resetsAt: now + 1 })
    expect(currentWindows(of('claude', renewed, week), now)).toEqual([week])
    expect(currentWindows(of('claude', week), now + 1)).toEqual([])
    expect([currentWindows(null, now), currentWindows(undefined, now)]).toEqual([[], []])
  })

  it('without a time to renew, lasts no more than the window itself', () => {
    const limits = of('claude', limit(90, { resetsAt: null }), limit(10, { minutes: null, resetsAt: null }))
    expect(currentWindows(limits, now + 5 * HOUR - 1)).toHaveLength(2)
    expect(currentWindows(limits, now + 5 * HOUR)).toEqual([limits.windows[1]])
  })

  it('finds the next one', () => {
    const lists = [of('claude', limit(1, { resetsAt: now - 1 }), limit(1, { resetsAt: null })), of('codex', limit(1))]
    expect(nextRenewal(lists, now)).toBe(now + HOUR)
    expect(nextRenewal(lists, now + HOUR)).toBe(now + 5 * HOUR)
    expect(nextRenewal([null, undefined], now)).toBeUndefined()
  })
})

describe('the highest limit', () => {
  const highest = (...lists: AgentLimits[]) => highestLimit(lists, now)

  it('calls from 80%, and more from 95%, as they are written', () => {
    expect(highest(of('claude', limit(79.4)))).toBeNull()
    expect(highest(of('claude', limit(79.5)))).toEqual({ agent: 'claude', percent: 79.5, level: 'high' })
    expect(highest(of('claude', limit(94)))?.level).toBe('high')
    expect(highest(of('codex', limit(95)))).toEqual({ agent: 'codex', percent: 95, level: 'critical' })
    expect(highest(of('codex', limit(140)))?.level).toBe('critical')
  })

  it('is of either agent, among the windows that did not renew', () => {
    const claude = of('claude', limit(99, { resetsAt: now }), limit(82))
    expect(highest(claude, of('codex', limit(10), limit(88)))).toMatchObject({ agent: 'codex', percent: 88 })
    expect(highest(claude)).toMatchObject({ agent: 'claude', percent: 82 })
    expect(highest()).toBeNull()
  })
})
