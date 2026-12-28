// How much of the plan of each agent was used, and until when that is true.

import { useEffect, useState } from 'react'
import type { AgentLimits, AgentName, LimitWindow } from '../../../shared/api'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** From here on what was read may not be so anymore, and its age is told. */
const OLD_MS = 10 * MINUTE
const HIGH = 80
const CRITICAL = 95

type Limits = AgentLimits | null | undefined

/** What the agents give no length for, or what is only part of one that they do. */
const kindNames: Record<string, string> = {
  five_hour: '5 horas',
  seven_day: 'Semana',
  seven_day_opus: 'Semana, Opus',
  seven_day_sonnet: 'Semana, Sonnet',
  spend_limit: 'Limite de gasto'
}

/** The agents do not always give the exact length. */
const isAbout = (minutes: number, expected: number) => Math.abs(minutes - expected) <= expected * 0.05
const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

export function windowName({ minutes, kind }: Pick<LimitWindow, 'minutes' | 'kind'>): string {
  if (minutes === null) return kindNames[kind] ?? 'Outro limite'
  if (isAbout(minutes, 5 * 60)) return '5 horas'
  if (isAbout(minutes, 7 * 24 * 60)) return 'Semana'
  if (minutes < 60) return counted(minutes, 'minuto', 'minutos')
  const hours = Math.round(minutes / 60)
  return hours < 24 ? counted(hours, 'hora', 'horas') : counted(Math.round(hours / 24), 'dia', 'dias')
}

const weekdays = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb']
const two = (value: number) => String(value).padStart(2, '0')
const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0)

/** In the time zone of the person. */
export function renewalLabel(resetsAt: number, now: number): string {
  const date = new Date(resetsAt)
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`
  // Rounded for the days that daylight saving makes longer or shorter.
  const days = Math.round((midnight(resetsAt) - midnight(now)) / DAY)
  if (days <= 0) return `renova às ${time}`
  if (days === 1) return `renova amanhã, ${time}`
  // From then on the name of the day could be of this week.
  if (days < 7) return `renova ${weekdays[date.getDay()]}, ${time}`
  return `renova em ${two(date.getDate())}/${two(date.getMonth() + 1)}`
}

/** Null for what is recent. */
export function ageLabel(readAt: number, now: number): string | null {
  const age = now - readAt
  if (age <= OLD_MS) return null
  if (age < HOUR) return `lido há ${Math.floor(age / MINUTE)} min`
  if (age < DAY) return `lido há ${Math.floor(age / HOUR)} h`
  return `lido há ${counted(Math.floor(age / DAY), 'dia', 'dias')}`
}

/** When what was read of a window stops being so. Without a time to renew, it lasts its length at most. */
const endOf = ({ resetsAt, minutes }: LimitWindow, readAt: number): number =>
  resetsAt ?? (minutes === null ? Infinity : readAt + minutes * MINUTE)

/** The ones that did not renew since they were read. */
export const currentWindows = (limits: Limits, now: number): LimitWindow[] =>
  limits?.windows.filter((window) => endOf(window, limits.readAt) > now) ?? []

/** When the next of them renews. */
export function nextRenewal(lists: Limits[], now: number): number | undefined {
  const ends = lists.flatMap((limits) => currentWindows(limits, now).map((window) => endOf(window, limits!.readAt)))
  const next = Math.min(...ends)
  return Number.isFinite(next) ? next : undefined
}

export type LimitLevel = 'high' | 'critical'

/** By the number that is shown, which is rounded. */
export function levelOf(percent: number): LimitLevel | undefined {
  const shown = Math.round(percent)
  return shown >= CRITICAL ? 'critical' : shown >= HIGH ? 'high' : undefined
}

/** The one to be told about, if any is that high. */
export function highestLimit(
  lists: Limits[],
  now: number
): { agent: AgentName; percent: number; level: LimitLevel } | null {
  const all = lists.flatMap((limits) =>
    currentWindows(limits, now).map(({ percentUsed }) => ({ agent: limits!.agent, percent: percentUsed }))
  )
  const highest = all.reduce<(typeof all)[number] | null>((top, one) => (top && top.percent >= one.percent ? top : one), null)
  const level = highest && levelOf(highest.percent)
  return highest && level ? { ...highest, level } : null
}

/** The time, once a minute and as soon as one of the windows renews. */
export function useLimitsClock(lists: Limits[]): number {
  const [now, setNow] = useState(Date.now)
  const next = nextRenewal(lists, now)
  useEffect(() => {
    const wait = Math.min(MINUTE, Math.max(1, (next ?? Infinity) - Date.now()))
    // Always another number, or there would be no next time.
    const timer = setTimeout(() => setNow((before) => (Date.now() === before ? before + 1 : Date.now())), wait)
    return () => clearTimeout(timer)
  }, [now, next])
  return now
}
