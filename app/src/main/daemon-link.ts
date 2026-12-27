// The one connection of the app to the engine, over its whole life: connecting,
// losing it and coming back. Nothing is kept from one engine to the next.

import type { ConnectionStatus, Result } from '../shared/api'
import type { DaemonEvent, Project, Session } from '../shared/protocol'
import { connectionLost, type DaemonClient, DaemonError, type DaemonHandlers } from './daemon-client'

export interface LinkOptions {
  connect(handlers: DaemonHandlers): Promise<DaemonClient>
  onStatus(status: ConnectionStatus): void
  onEvent(event: DaemonEvent): void
  onOutput(id: number, offset: number, data: Buffer): void
}

type Failure = Extract<Result<never>, { ok: false }>

function failure(error: unknown): Failure {
  const code = error instanceof DaemonError ? error.code : 'internal'
  return { ok: false, code, message: error instanceof Error ? error.message : String(error) }
}

const done: Result<void> = { ok: true, value: undefined }

export class DaemonLink {
  status: ConnectionStatus = 'connecting'

  private client: DaemonClient | undefined
  private attempt: Promise<Result<void>> | undefined
  /** What to answer while there is no connection. */
  private unavailable = failure(connectionLost())
  private hasConnected = false
  /** Sessions whose output goes to the window. */
  private readonly attached = new Set<number>()
  private readonly options: LinkOptions

  constructor(options: LinkOptions) {
    this.options = options
  }

  /** Process id of the engine connected to. */
  get pid(): number | undefined {
    return this.client?.pid
  }

  /** Connects, or comes back after a loss or a failure. */
  connect(): Promise<Result<void>> {
    if (this.client) return Promise.resolve(done)
    this.attempt ??= this.open().finally(() => (this.attempt = undefined))
    return this.attempt
  }

  private async open(): Promise<Result<void>> {
    this.setStatus('connecting')
    try {
      const client = await this.options.connect({
        onEvent: (event) => {
          if (event.event === 'session.closed') this.attached.delete(event.data.id)
          this.options.onEvent(event)
        },
        onOutput: (id, offset, data) => {
          if (this.attached.has(id)) this.options.onOutput(id, offset, data)
        }
      })
      this.client = client
      this.hasConnected = true
      this.setStatus('connected')
      void client.closed.then(() => this.lose(client))
      return done
    } catch (error) {
      this.unavailable = failure(error)
      // "lost" only makes sense after a connection.
      if (this.hasConnected) this.setStatus('lost')
      return this.unavailable
    }
  }

  private lose(client: DaemonClient): void {
    if (this.client !== client) return
    this.client = undefined
    this.attached.clear()
    this.unavailable = failure(connectionLost())
    this.setStatus('lost')
  }

  private setStatus(status: ConnectionStatus): void {
    if (status === this.status) return
    this.status = status
    this.options.onStatus(status)
  }

  async request<T>(method: string, params: object = {}): Promise<Result<T>> {
    if (!this.client) return this.unavailable
    try {
      return { ok: true, value: await this.client.request<T>(method, params) }
    } catch (error) {
      return failure(error)
    }
  }

  /** Waits for the connection being made, if any. */
  async state(): Promise<Result<{ projects: Project[]; sessions: Session[] }>> {
    await this.attempt
    return this.request('state')
  }

  async attach(id: number): Promise<Result<{ replayStart: number; replayEnd: number }>> {
    if (!this.client) return this.unavailable
    this.attached.add(id)
    const result = await this.request<{ replayStart: number; replayEnd: number }>('session.attach', { id })
    if (!result.ok) this.attached.delete(id)
    return result
  }

  detach(id: number): void {
    if (this.attached.delete(id)) void this.request('session.detach', { id })
  }

  /** When the window goes away, so that no session stays paused for its acks. */
  detachAll(): void {
    for (const id of this.attached) this.detach(id)
  }

  resize(id: number, cols: number, rows: number): void {
    void this.request('session.resize', { id, cols, rows })
  }

  ack(id: number, offset: number): void {
    void this.request('session.ack', { id, offset })
  }

  input(id: number, data: Buffer): void {
    this.client?.input(id, data)
  }

  close(): void {
    const client = this.client
    this.client = undefined
    client?.close()
  }
}
