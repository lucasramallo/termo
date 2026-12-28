// The one connection of the app to the engine, over its whole life: connecting,
// losing it and coming back. Nothing is kept from one engine to the next, but a
// new program that takes the place of the engine goes on with its sessions.

import type { ConnectionStatus, Replay, Result } from '../shared/api'
import type { DaemonEvent, EngineSnapshot } from '../shared/protocol'
import { connectionLost, type DaemonClient, DaemonError, type DaemonHandlers } from './daemon-client'
import { isRunning } from './daemon-process'
import { EngineMirror } from './engine-mirror'

export interface LinkOptions {
  connect(handlers: DaemonHandlers): Promise<DaemonClient>
  /** To an engine that is already running, or fails: also once `goOn` is false. */
  reconnect(handlers: DaemonHandlers, timeoutMs: number, goOn: () => boolean): Promise<DaemonClient>
  /** Ends an engine with its sessions, or fails with the engine as it was. */
  end(client: DaemonClient): Promise<void>
  onStatus(status: ConnectionStatus): void
  onEvent(event: DaemonEvent): void
  /** Each answer of `state()`. */
  onState?(state: EngineSnapshot): void
  onOutput(id: number, offset: number, data: Buffer): void
  /** For the tests. */
  limits?: Partial<typeof LIMITS>
}

const LIMITS = {
  /** For what was asked before an update to be answered. */
  quietMs: 5000,
  /** For the engine to refuse a new program or to give it its place. It tries the program twice, 5 s at most each. */
  replaceMs: 15_000,
  /** For the new program to answer, whatever is known of its process. */
  resumeMs: 5000,
  /** The same while its process is alive, with everything attached again. The sessions may be there. */
  patienceMs: 20_000
}

type Failure = Extract<Result<never>, { ok: false }>

function failure(error: unknown): Failure {
  const code = error instanceof DaemonError ? error.code : 'internal'
  return { ok: false, code, message: error instanceof Error ? error.message : String(error) }
}

const done: Result<void> = { ok: true, value: undefined }
const busy = () => new DaemonError('busy', 'O motor está ocupado. Tente de novo.')
const notReplaced = () =>
  new DaemonError('update_failed', 'A versão nova não funcionou. O motor anterior continua com as sessões.')

/** A session whose output goes to the window. */
interface View {
  /** Where the output that the window was given ends. */
  received: number
  /** Up to where the window told that it was processed. */
  acked: number
}

/** The engine being replaced or ended. */
interface Change {
  pid: number
  over: Promise<void>
  /** Typed meanwhile, in order. */
  held: { id: number; data: Buffer }[]
  /** Sessions that can take it, if known. */
  running: Set<number> | undefined
}

/** What an engine tells of itself. */
export type EngineInfo = Pick<DaemonClient, 'pid' | 'build' | 'canReplace'>

export class DaemonLink {
  status: ConnectionStatus = 'connecting'

  private client: DaemonClient | undefined
  private attempt: Promise<Result<void>> | undefined
  private change: Change | undefined
  /** What to answer while there is no connection. */
  private unavailable = failure(connectionLost())
  private hasConnected = false
  private readonly attached = new Map<number, View>()
  private readonly mirror = new EngineMirror()
  /** Whether the page wants the measures, and whether the window is out of sight. */
  private readonly monitor = { wanted: false, hidden: false }
  /** Requests without an answer yet. */
  private readonly pending = new Set<Promise<unknown>>()
  private readonly options: LinkOptions
  private readonly limits: typeof LIMITS

  constructor(options: LinkOptions) {
    this.options = options
    this.limits = { ...LIMITS, ...options.limits }
  }

  /** Process id of the engine connected to, which an update that keeps the sessions does not change. */
  get pid(): number | undefined {
    return this.client?.pid ?? this.change?.pid
  }

  /** Undefined without a connection, and during an update. */
  get engine(): EngineInfo | undefined {
    return this.change ? undefined : this.client
  }

  /** Connects, or comes back after a loss or a failure. */
  async connect(): Promise<Result<void>> {
    while (this.change) await this.change.over
    if (this.client) return done
    this.attempt ??= this.open().finally(() => (this.attempt = undefined))
    return this.attempt
  }

  private async open(): Promise<Result<void>> {
    this.setStatus('connecting')
    try {
      this.take(await this.options.connect(this.handlers))
      this.setStatus('connected')
      return done
    } catch (error) {
      this.unavailable = failure(error)
      // "lost" only makes sense after a connection.
      if (this.hasConnected) this.setStatus('lost')
      return this.unavailable
    }
  }

  private take(client: DaemonClient): void {
    this.client = client
    this.hasConnected = true
    // The engine before this one had the request, if there was one.
    if (this.measures) void client.request('monitor.watch', { on: true }).catch(() => {})
    void client.closed.then(() => {
      // During an update, whoever does it knows what to do.
      if (this.client === client && !this.change) this.lose()
    })
  }

  private readonly handlers: DaemonHandlers = {
    onEvent: (event) => this.receive(event),
    onOutput: (id, offset, data) => {
      const view = this.attached.get(id)
      if (!view) return
      const end = offset + data.length
      if (end > view.received) this.options.onOutput(id, offset, data)
      if (offset >= view.received) {
        view.received = end
        return
      }
      // Again, after an update: the window drops what it had, and does not tell
      // for a second time that it was processed.
      view.received = Math.max(view.received, end)
      void this.request('session.ack', { id, offset: Math.min(view.acked, end) })
    }
  }

  private receive(event: DaemonEvent): void {
    if (event.event === 'session.closed') this.attached.delete(event.data.id)
    this.mirror.receive(event)
    this.options.onEvent(event)
  }

  private lose(): void {
    this.client = undefined
    this.attached.clear()
    this.mirror.forget()
    this.unavailable = failure(connectionLost())
    this.setStatus('lost')
  }

  private setStatus(status: ConnectionStatus): void {
    if (status === this.status) return
    this.status = status
    this.options.onStatus(status)
  }

  /** Waits for an update to end. False if the engine from before it is gone. */
  private async settle(): Promise<boolean> {
    const { pid } = this
    while (this.change) await this.change.over
    return this.client !== undefined && this.client.pid === pid
  }

  async request<T>(method: string, params: object = {}): Promise<Result<T>> {
    if (this.change && !(await this.settle())) return failure(connectionLost())
    if (!this.client) return this.unavailable
    const answer = this.client.request<T>(method, params)
    this.pending.add(answer)
    try {
      return { ok: true, value: await answer }
    } catch (error) {
      return failure(error)
    } finally {
      this.pending.delete(answer)
    }
  }

  /** Waits for the connection being made, if any. */
  async state(): Promise<Result<EngineSnapshot>> {
    await this.attempt
    // From any engine.
    while (this.change) await this.change.over
    const result = await this.request<EngineSnapshot>('state')
    if (result.ok) {
      this.mirror.learn(result.value)
      this.options.onState?.(result.value)
    }
    return result
  }

  async attach(id: number): Promise<Result<Replay>> {
    if (this.change && !(await this.settle())) return failure(connectionLost())
    if (!this.client) return this.unavailable
    const view: View = { received: 0, acked: 0 }
    this.attached.set(id, view)
    const result = await this.request<Replay>('session.attach', { id })
    if (result.ok) view.received = view.acked = result.value.replayStart
    else if (this.attached.get(id) === view) this.attached.delete(id)
    return result
  }

  detach(id: number): void {
    if (this.attached.delete(id)) void this.request('session.detach', { id })
  }

  /** When the window goes away, so that no session stays paused for its acks. */
  detachAll(): void {
    for (const id of [...this.attached.keys()]) this.detach(id)
    if (this.monitor.wanted) void this.watchMonitor(false)
  }

  private get measures(): boolean {
    return this.monitor.wanted && !this.monitor.hidden
  }

  /** Until turned off, also from the engines that come after this one. */
  watchMonitor(on: boolean): Promise<Result<unknown>> {
    this.monitor.wanted = on
    return this.request('monitor.watch', { on: this.measures })
  }

  /** While the window is out of sight nothing is measured. The page does not know when that is. */
  hideMonitor(hidden: boolean): void {
    if (this.monitor.hidden === hidden) return
    this.monitor.hidden = hidden
    if (this.monitor.wanted) void this.request('monitor.watch', { on: this.measures })
  }

  /** An engine from before an update does not know it, which is fine. */
  seen(id: number): void {
    void this.request('session.seen', { id })
  }

  resize(id: number, cols: number, rows: number): void {
    void this.request('session.resize', { id, cols, rows })
  }

  ack(id: number, offset: number): void {
    const view = this.attached.get(id)
    if (view) view.acked = Math.max(view.acked, offset)
    void this.request('session.ack', { id, offset })
  }

  input(id: number, data: Buffer): void {
    if (this.change) this.change.held.push({ id, data })
    else this.client?.input(id, data)
  }

  /**
   * Gives the place of the engine to the program in `binary`, with the sessions
   * as they are. If it fails, the engine goes on, unless the status is `lost`.
   */
  replace(binary: string): Promise<Result<void>> {
    return this.update(async (client, change) => {
      const answer = client.request('engine.replace', { binary }).then(
        () => undefined,
        (error: DaemonError) => error
      )
      const refused = await within(this.limits.replaceMs, answer)
      if (refused && refused.code !== 'connection_lost') throw refused
      // It had no answer, so it is known by the build.
      client.close()
      this.client = undefined
      const next = await this.resume(change)
      if (next.build === client.build) throw notReplaced()
    })
  }

  /** Ends the engine, with its sessions, and starts another. */
  restart(): Promise<Result<void>> {
    return this.update(async (client, change) => {
      await this.options.end(client)
      // No session is left to type to.
      change.running = new Set()
      this.client = undefined
      client.close()
      this.attached.clear()
      this.mirror.forget()
      this.setStatus('connecting')
      this.take(await this.options.connect(this.handlers))
    })
  }

  private async update(run: (client: DaemonClient, change: Change) => Promise<void>): Promise<Result<void>> {
    if (this.change) return failure(busy())
    const { client } = this
    if (!client) return this.unavailable
    let release!: () => void
    const over = new Promise<void>((resolve) => (release = resolve))
    const change: Change = { pid: client.pid, over, held: [], running: undefined }
    this.change = change
    this.setStatus('updating')
    let result = done
    try {
      // Or their answers could be lost, as that of a session being created.
      const answered = Promise.allSettled([...this.pending]).then(() => true)
      if (!(await within(this.limits.quietMs, answered))) throw busy()
      await run(client, change)
    } catch (error) {
      result = failure(error)
    }
    this.change = undefined
    this.finish(change, result)
    release()
    return result
  }

  private finish({ pid, held, running }: Change, result: Result<void>): void {
    if (!this.client?.alive) {
      this.lose()
      if (!result.ok) this.unavailable = result
      return
    }
    // Never to another engine, whose sessions have the same ids.
    if (this.client.pid === pid) {
      for (const { id, data } of held) if (!running || running.has(id)) this.client.input(id, data)
    }
    this.setStatus('connected')
  }

  /** Connects to the program that took the place of the engine, and goes on from where things were. */
  private async resume(change: Change): Promise<DaemonClient> {
    const { resumeMs, patienceMs } = this.limits
    const start = performance.now()
    const longest = Math.max(resumeMs, patienceMs)
    const goOn = () => performance.now() - start < resumeMs || isRunning(change.pid)
    const next = await this.options.reconnect(this.handlers, longest, goOn)
    const timer = setTimeout(() => next.close(), start + longest - performance.now())
    try {
      if (next.pid !== change.pid) throw connectionLost()
      const now = await next.request<EngineSnapshot>('state')
      change.running = new Set(now.sessions.filter(({ status }) => status === 'running').map(({ id }) => id))
      for (const event of this.mirror.catchUp(now)) this.receive(event)
      for (const [id, view] of [...this.attached]) await this.attachAgain(next, id, view)
      this.take(next)
      return next
    } catch (error) {
      next.close()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private async attachAgain(client: DaemonClient, id: number, view: View): Promise<void> {
    // Hidden meanwhile.
    if (this.attached.get(id) !== view) return
    try {
      const { replayStart, prelude = '' } = await client.request<Replay>('session.attach', { id })
      // What was between is gone: the window is told as when it falls behind.
      if (replayStart > view.received) {
        view.received = replayStart
        this.receive({ event: 'session.skipped', data: { id, offset: replayStart, prelude } })
      }
    } catch (error) {
      if (!client.alive) throw error
      this.attached.delete(id)
      // Only logs, which no state has: the window does not know yet.
      if (error instanceof DaemonError && error.code === 'not_found') {
        this.receive({ event: 'session.closed', data: { id } })
      }
    }
  }

  close(): void {
    const client = this.client
    this.client = undefined
    client?.close()
  }
}

/** Undefined if it takes longer. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
