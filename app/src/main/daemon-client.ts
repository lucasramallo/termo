// One connection to the engine.

import { createConnection, type Socket } from 'node:net'
import { type DaemonEvent, PROTOCOL_VERSION } from '../shared/protocol'
import { encodeFrame, type Frame, FrameDecoder } from './frames'

export interface DaemonHandlers {
  onEvent?(event: DaemonEvent): void
  onOutput?(session: number, offset: number, data: Buffer): void
}

/** `code` is the one of the engine, or one of the app for the connection. */
export class DaemonError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const connectionLost = () => new DaemonError('connection_lost', 'A conexão com o motor foi perdida.')

const MISMATCH = 'O motor em execução é de outra versão. Encerre as sessões e reinicie o motor.'

/** Input is split so that no paste can exceed the frame limit. */
const INPUT_CHUNK = 1024 * 1024

interface Hello {
  pid: number
  build?: string
  canReplace?: boolean
}

interface Pending {
  resolve(value: unknown): void
  reject(error: DaemonError): void
}

type Message = {
  id?: number
  result?: unknown
  error?: { code: string; message: string }
  event?: string
  data?: unknown
}

export class DaemonClient {
  /** Process id of the engine. Session ids are only meaningful within it. */
  pid = 0
  /**
   * Which program the engine runs: the same as another only if both have the same
   * content. Empty if it could not tell, and undefined for an engine from before
   * it could be replaced.
   */
  build: string | undefined
  /** Whether another program can take its place without ending the sessions. */
  canReplace = false
  /** Resolves when the connection ends, for any reason. */
  readonly closed: Promise<void>

  private readonly pending = new Map<number, Pending>()
  private readonly decoder = new FrameDecoder()
  private queue: Frame[] = []
  private lastId = 0
  private deferred = false
  private socketClosed = false
  private settleClosed!: () => void
  private readonly socket: Socket
  private readonly handlers: DaemonHandlers

  private constructor(socket: Socket, handlers: DaemonHandlers) {
    this.socket = socket
    this.handlers = handlers
    this.closed = new Promise((resolve) => (this.settleClosed = resolve))
    socket.on('data', (chunk) => {
      try {
        for (const frame of this.decoder.push(chunk)) this.queue.push(frame)
      } catch {
        socket.destroy()
      }
      this.drain()
    })
    // 'close' always follows.
    socket.on('error', () => {})
    socket.on('close', () => {
      this.socketClosed = true
      this.drain()
    })
  }

  static async connect(endpoint: string, handlers: DaemonHandlers = {}, timeoutMs = 5000): Promise<DaemonClient> {
    const client = new DaemonClient(createConnection(endpoint), handlers)
    const timer = setTimeout(() => client.close(), timeoutMs)
    try {
      const hello = await client.request<Hello>('hello', { protocol: PROTOCOL_VERSION })
      client.pid = hello.pid
      client.build = typeof hello.build === 'string' ? hello.build : undefined
      client.canReplace = hello.canReplace === true
      return client
    } catch (error) {
      client.close()
      if (error instanceof DaemonError && error.code === 'protocol_mismatch') {
        throw new DaemonError(error.code, MISMATCH)
      }
      throw new DaemonError('connection_failed', 'Não foi possível conectar ao motor.')
    } finally {
      clearTimeout(timer)
    }
  }

  /** False once the connection has ended, a little before `closed` tells it. */
  get alive(): boolean {
    return !this.socket.destroyed
  }

  request<T>(method: string, params: object = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.socket.destroyed) return reject(connectionLost())
      const id = ++this.lastId
      let wire: Buffer
      try {
        wire = encodeFrame({ type: 'json', value: { id, method, params } })
      } catch {
        return reject(new DaemonError('invalid_params', 'Parâmetros inválidos.'))
      }
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.socket.write(wire)
    })
  }

  /** Has no answer; dropped if the connection is gone. */
  input(session: number, data: Buffer): void {
    for (let start = 0; start < data.length && !this.socket.destroyed; start += INPUT_CHUNK) {
      this.socket.write(encodeFrame({ type: 'input', session, data: data.subarray(start, start + INPUT_CHUNK) }))
    }
  }

  close(): void {
    this.queue = []
    this.socket.destroy()
  }

  /**
   * Handles the frames in order, pausing after each reply: whoever awaits it
   * runs before what the engine sent next, such as the replay of an attach.
   */
  private drain(): void {
    if (this.deferred) return
    for (let frame = this.queue.shift(); frame; frame = this.queue.shift()) {
      if (this.dispatch(frame)) {
        this.deferred = true
        setImmediate(() => {
          this.deferred = false
          this.drain()
        })
        return
      }
    }
    if (this.socketClosed) this.finish()
  }

  /** Whether the frame was a reply. */
  private dispatch(frame: Frame): boolean {
    if (frame.type === 'output') this.handlers.onOutput?.(frame.session, frame.offset, frame.data)
    if (frame.type !== 'json') return false
    const message = frame.value as Message
    if (message.event !== undefined) {
      this.handlers.onEvent?.({ event: message.event, data: message.data } as DaemonEvent)
      return false
    }
    const pending = this.pending.get(message.id!)
    if (!pending) return false
    this.pending.delete(message.id!)
    if (message.error) pending.reject(new DaemonError(message.error.code, message.error.message))
    else pending.resolve(message.result)
    return true
  }

  private finish(): void {
    for (const pending of this.pending.values()) pending.reject(connectionLost())
    this.pending.clear()
    this.settleClosed()
  }
}
