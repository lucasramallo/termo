// The limits of the ChatGPT plan that Codex uses. Only Codex talks to its
// server, with the login of the person: here its answer is asked for and kept.

import type { CodexLimits } from '../shared/api'
import type { DaemonEvent, LimitWindow } from '../shared/protocol'

/** What came of asking Codex once. */
export type CodexReading =
  | { status: 'read'; windows: LimitWindow[] }
  /** As in `CodexLimits`. */
  | { status: 'off' | 'unavailable' | 'failed' }

/** From the start of one reading to the start of the next. */
const INTERVAL_MS = 60_000

/** What JSON-RPC says when a request will not work, however often it is repeated. */
const REFUSED = [-32600, -32601]

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** From the answer to `account/rateLimits/read`, if there was one. */
export function codexReading(answer: Json | undefined): CodexReading {
  if (isObject(answer?.['error'])) {
    // No login, an API key and an old Codex all come like this: only the
    // message, which may change, would tell them apart.
    return { status: REFUSED.includes(answer['error']['code'] as number) ? 'unavailable' : 'failed' }
  }
  const result = answer?.['result']
  if (!isObject(result)) return { status: 'failed' }
  // The other ids are of single models. An old Codex has no list of them.
  const byId = result['rateLimitsByLimitId']
  const limits = (isObject(byId) ? byId['codex'] : undefined) ?? result['rateLimits']
  if (!isObject(limits)) return { status: 'failed' }
  const windows = ['primary', 'secondary'].flatMap((kind) => windowOf(kind, limits[kind]))
  return { status: 'read', windows }
}

/** None if the plan does not have it. */
function windowOf(kind: string, value: unknown): LimitWindow[] {
  if (!isObject(value)) return []
  const { usedPercent, windowDurationMins, resetsAt } = value
  if (typeof usedPercent !== 'number' || !(usedPercent >= 0)) return []
  return [
    {
      minutes: isPositive(windowDurationMins) ? windowDurationMins : null,
      kind,
      percentUsed: usedPercent,
      resetsAt: isPositive(resetsAt) ? resetsAt * 1000 : null
    }
  ]
}

export interface CodexLimitsOptions {
  read(): Promise<CodexReading>
  /** After each reading, and when the plugin changes. */
  onChange(limits: CodexLimits): void
}

export class CodexLimitsReader {
  current: CodexLimits = { status: 'unread', limits: null }

  /** Sessions where Codex has finished, until it works again. */
  private readonly finished = new Set<number>()
  /** The one under way. */
  private reading: symbol | undefined
  private timer: NodeJS.Timeout | undefined
  private nextAt = -Infinity
  private hidden = false
  /** The window asked while it was out of sight. */
  private missed = false
  private readonly options: CodexLimitsOptions

  constructor(options: CodexLimitsOptions) {
    this.options = options
  }

  /** Reads now, or as soon as the interval allows. Whoever asks during a reading gets that one. */
  refresh(): void {
    if (this.reading || this.timer) return
    // Not the time of day, which may be set back.
    const wait = this.nextAt - performance.now()
    if (wait <= 0) return void this.read()
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.read()
    }, wait)
    this.timer.unref()
  }

  /** For the window, whose page goes on asking without knowing that nobody sees it. */
  refreshInSight(): void {
    if (this.hidden) this.missed = true
    else this.refresh()
  }

  hide(hidden: boolean): void {
    this.hidden = hidden
    if (hidden || !this.missed) return
    this.missed = false
    this.refresh()
  }

  /** After a change of the plugin of Codex, without which nothing is read. */
  pluginChanged(change: 'install' | 'remove', worked: boolean): void {
    if (worked && change === 'remove') {
      // What is on its way is from before.
      clearTimeout(this.timer)
      this.timer = undefined
      this.reading = undefined
      return this.learn({ status: 'off', limits: null })
    }
    if (worked && this.current.status === 'off') this.learn({ status: 'unread', limits: null })
    this.refresh()
  }

  /** Reads again when Codex finishes, since it has just used some of the limits. */
  receive({ event, data }: DaemonEvent): void {
    if (event === 'session.closed') this.finished.delete(data.id)
    if (event !== 'session.updated') return
    const finished = data.agent?.name === 'codex' && ['done', 'failed'].includes(data.agent.status)
    if (!finished) this.finished.delete(data.id)
    else if (!this.finished.has(data.id)) {
      this.finished.add(data.id)
      this.refresh()
    }
  }

  /** When the engine is gone: the next one uses the same ids. */
  forget(): void {
    this.finished.clear()
  }

  private async read(): Promise<void> {
    const id = Symbol()
    this.reading = id
    this.nextAt = performance.now() + INTERVAL_MS
    const reading = await this.options.read().catch((error): CodexReading => {
      console.error('Não foi possível ler os limites do Codex:', error)
      return { status: 'failed' }
    })
    if (this.reading !== id) return
    this.reading = undefined
    const { status } = reading
    if (status === 'read') {
      this.learn({ status, limits: { agent: 'codex', windows: reading.windows, readAt: Date.now() } })
    } else {
      // What was known goes on with its age after a failure. Otherwise it may be of a login that is gone.
      this.learn({ status, limits: status === 'failed' ? this.current.limits : null })
    }
  }

  private learn(limits: CodexLimits): void {
    this.current = limits
    this.options.onChange(limits)
  }
}
