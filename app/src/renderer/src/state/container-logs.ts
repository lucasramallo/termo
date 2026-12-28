// The log of the container that the Painel shows. The engine opens a session for
// it, which ends with the container: this opens another when it runs again.

import type { Container, DaemonEvent, Result, Session } from '../../../shared/api'
import { isWriting } from './containers'

/**
 * Until the news that the container stopped, which may come after the end of its
 * log. Without them it is already running again, or somebody else ended the log.
 */
const SETTLE_MS = 1000
/** A log that lasts less than this may end at once the next time too. */
const SHORT_MS = 5000
const MAX_WAIT_MS = 30_000

export interface ContainerLog {
  /** Of the container. */
  id: string
  /** The last one, which may have ended. Null until there is one. */
  session: Session | null
  /** Why the last try gave none. */
  failure: string | null
}

export interface LogsHost {
  /** The container whose log is the one to show, if any. */
  target(): Container | undefined
  /** A terminal could attach now. */
  onScreen(): boolean
  open(id: string): Promise<Result<Session>>
  /** Ends a session that nobody will attach to. */
  close(session: number): void
  /** After each change. */
  show(log: ContainerLog | null): void
}

interface Followed extends ContainerLog {
  opening: boolean
  /** When its session came. */
  since: number
  /** How many in a row were short, and until when that makes the next one wait. */
  short: number
  free: number
  /** The container was seen stopped since the last try. */
  stopped: boolean
  /** The next try. */
  next: { at: number; timer: ReturnType<typeof setTimeout> } | undefined
}

export type ContainerLogs = ReturnType<typeof createContainerLogs>

export function createContainerLogs(host: LogsHost) {
  let current: Followed | null = null
  /** Tries without an answer, and what was told meanwhile: the events may come first. Null for a session that is gone. */
  let asking = 0
  const told = new Map<number, Session | null>()
  /** Of the engine: another one uses the same ids. */
  let engine = {}

  const show = () => host.show(current && { id: current.id, session: current.session, failure: current.failure })

  function cancel(log: Followed | null): void {
    clearTimeout(log?.next?.timer)
    if (log) log.next = undefined
  }

  /** When to ask for a session. Null if none is needed. */
  function timeOf(log: Followed, container: Container): number | null {
    if (log.opening || log.failure !== null || !host.onScreen()) return null
    if (log.session && (log.session.status === 'running' || !isWriting(container))) return null
    const now = performance.now()
    return Math.max(log.free, log.session && !log.stopped ? now + SETTLE_MS : now)
  }

  /** After anything that may matter changed. */
  function update(): void {
    const container = host.target()
    if (container?.id !== current?.id) {
      cancel(current)
      current = container
        ? { id: container.id, session: null, failure: null, opening: false, since: 0, short: 0, free: 0, stopped: false, next: undefined }
        : null
      show()
    }
    const log = current
    // `show` may have come back here.
    if (!log || container?.id !== log.id) return
    if (!isWriting(container)) log.stopped = true
    else if (log.stopped && log.failure !== null && !log.opening) {
      // It runs again, which may be all that was missing.
      log.failure = null
      show()
    }
    const at = timeOf(log, container)
    // Not later because something else changed.
    if (at !== null && log.next && log.next.at <= at) return
    cancel(log)
    if (at === null) return
    const delay = at - performance.now()
    if (delay <= 0) void open(log)
    else log.next = { at, timer: setTimeout(() => void open(log), delay) }
  }

  async function open(log: Followed): Promise<void> {
    cancel(log)
    log.opening = true
    log.stopped = false
    const asked = engine
    asking += 1
    const result = await host.open(log.id)
    if (asked !== engine) return
    asking -= 1
    const news = result.ok ? told.get(result.value.id) : undefined
    if (asking === 0) told.clear()
    if (log !== current) {
      // The person went on to something else.
      if (result.ok && news !== null) host.close(result.value.id)
      return
    }
    log.opening = false
    if (result.ok) {
      log.since = performance.now()
      take(log, news === undefined ? result.value : news, true)
    } else {
      log.failure = result.message
      show()
      update()
    }
  }

  /** `session` is null if it is gone, which one that nobody attached to in time is. */
  function take(log: Followed, session: Session | null, isNew = false): void {
    const ran = isNew || log.session?.status === 'running'
    if (ran && session?.status !== 'running') {
      const now = performance.now()
      log.short = now - log.since < SHORT_MS ? log.short + 1 : 0
      log.free = log.short < 2 ? now : now + Math.min(MAX_WAIT_MS, SETTLE_MS * 2 ** (log.short - 2))
    }
    log.session = session
    show()
    update()
  }

  function hear(id: number, session: Session | null): void {
    if (current?.session?.id === id) take(current, session)
    else if (asking > 0) told.set(id, session)
  }

  return {
    update,

    receive({ event, data }: DaemonEvent): void {
      if (event === 'session.updated' && data.kind === 'logs') hear(data.id, data)
      if (event === 'session.closed') hear(data.id, null)
    },

    /** No terminal could attach to it. */
    lose(session: number): void {
      if (current?.session?.id === session) take(current, null)
    },

    /** After a failure, if it is one of them. */
    retry(): void {
      if (!current || current.failure === null) return
      current.failure = null
      show()
      update()
    },

    /** With the engine that had them. */
    forget(): void {
      engine = {}
      asking = 0
      told.clear()
      cancel(current)
      current = null
    }
  }
}
