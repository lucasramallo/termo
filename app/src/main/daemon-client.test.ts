import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DaemonEvent, Project, Session } from '../shared/protocol'
import { DaemonClient, type DaemonHandlers } from './daemon-client'
import { buildOf, endpointPath } from './daemon-process'
import { encodeFrame, FrameDecoder } from './frames'
import { binary, type Sandbox, sandbox, startEngine, stop, unix, until } from './test-support/engine'

let box: Sandbox
let endpoint: string
let clients: DaemonClient[]
let servers: Server[]

beforeEach(() => {
  box = sandbox()
  endpoint = endpointPath(box.env)
  clients = []
  servers = []
})

afterEach(async () => {
  for (const client of clients) client.close()
  for (const server of servers) server.close()
  await box.dispose()
})

async function connect(handlers?: DaemonHandlers): Promise<DaemonClient> {
  const client = await DaemonClient.connect(endpoint, handlers)
  clients.push(client)
  return client
}

/** A stand-in engine, for what the real one cannot be made to do. */
async function fakeEngine(onRequest: (request: { id: number; method: string }, socket: Socket) => void) {
  mkdirSync(box.env['TERMO_RUNTIME_DIR']!, { recursive: true })
  const server = createServer((socket) => {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.type === 'json') onRequest(frame.value as { id: number; method: string }, socket)
      }
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(endpoint, resolve))
}

const json = (value: unknown) => encodeFrame({ type: 'json', value })
const helloReply = (id: number) => json({ id, result: { protocol: 1, version: 'x', pid: 1 } })

describe('DaemonClient against the engine', () => {
  it('says hello and keeps the pid of the engine', async () => {
    const pid = await startEngine(box)
    expect((await connect()).pid).toBe(pid)
  })

  it('learns which program the engine runs', async () => {
    await startEngine(box)
    const client = await connect()
    expect(client.build).toBe(await buildOf(binary))
    expect(client.build).toMatch(/^[0-9a-f]+$/)
    expect(client.canReplace).toBe(process.platform === 'linux')
    expect(client.alive).toBe(true)
  })

  it('sends requests and receives replies, events and output', async () => {
    await startEngine(box)
    const events: DaemonEvent[] = []
    const output: { session: number; offset: number; data: Buffer }[] = []
    const client = await connect({
      onEvent: (event) => events.push(event),
      onOutput: (session, offset, data) => output.push({ session, offset, data })
    })

    const project = await client.request<Project>('project.add', { path: box.root })
    expect(events).toEqual([{ event: 'project.added', data: project }])
    await expect(client.request('project.add', { path: join(box.root, 'missing') })).rejects.toMatchObject({
      code: 'not_a_directory'
    })

    const session = await client.request<Session>('session.create', {
      projectId: project.id,
      kind: 'shell',
      cols: 80,
      rows: 24
    })
    let outputBeforeReply = -1
    await client.request('session.attach', { id: session.id }).then(() => (outputBeforeReply = output.length))
    expect(outputBeforeReply).toBe(0)

    // Means the same to sh and to PowerShell, which needs CR to run it.
    client.input(session.id, Buffer.from('echo ter""mo-$((6*7))\r'))
    await until(
      () => Buffer.concat(output.map((piece) => piece.data)).includes('termo-42'),
      'the output of the command',
      // PowerShell takes seconds to start.
      12000
    )
    expect(output[0]!.session).toBe(session.id)
    expect(output[0]!.offset).toBe(0)
    expect(output[1]?.offset ?? output[0]!.data.length).toBe(output[0]!.data.length)
  })

  // Windows has no SIGSTOP to hold a request unanswered. The same rejection is
  // covered there with the stand-in engine below.
  it.runIf(unix)('rejects pending and later requests when the engine goes away', async () => {
    const pid = await startEngine(box)
    const client = await connect()
    // Stopped, the engine cannot answer before it dies.
    process.kill(pid, 'SIGSTOP')
    // Which takes a moment on a busy computer.
    const status = () => execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' })
    await vi.waitFor(() => expect(status()).toMatch(/^T/))
    const pending = expect(client.request('state')).rejects.toMatchObject({ code: 'connection_lost' })
    process.kill(pid, 'SIGKILL')
    await pending
    await client.closed
    await expect(client.request('state')).rejects.toMatchObject({ code: 'connection_lost' })
    await stop(pid)
  })

  it('fails to connect when nobody listens', async () => {
    await expect(connect()).rejects.toMatchObject({ code: 'connection_failed' })
  })
})

describe('DaemonClient ordering and errors', () => {
  it('takes nothing for granted from an engine that does not tell its build', async () => {
    await fakeEngine(({ id }, socket) => socket.write(helloReply(id)))
    const client = await connect()
    expect([client.build, client.canReplace]).toEqual([undefined, false])
  })

  it('rejects a pending request when the connection ends', async () => {
    await fakeEngine(({ id, method }, socket) => {
      if (method === 'hello') socket.write(helloReply(id))
      else socket.destroy()
    })
    const client = await connect()
    await expect(client.request('state')).rejects.toMatchObject({ code: 'connection_lost' })
    await client.closed
    await expect(client.request('state')).rejects.toMatchObject({ code: 'connection_lost' })
  })

  it('lets a reply be handled before the frames that follow it', async () => {
    await fakeEngine(({ id, method }, socket) => {
      if (method === 'hello') return void socket.write(helloReply(id))
      socket.write(
        Buffer.concat([json({ id, result: {} }), encodeFrame({ type: 'output', session: 1, offset: 0, data: Buffer.from('a') })])
      )
    })
    const order: string[] = []
    const client = await connect({ onOutput: () => order.push('output') })
    await client
      .request('session.attach', { id: 1 })
      .then((result) => result)
      .then(() => order.push('reply'))
    await until(() => order.length === 2, 'the output')
    expect(order).toEqual(['reply', 'output'])
  })

  it('delivers what arrived before the connection closed', async () => {
    await fakeEngine(({ id, method }, socket) => {
      if (method === 'hello') return void socket.write(helloReply(id))
      socket.end(Buffer.concat([json({ id, result: 'first' }), json({ event: 'session.closed', data: { id: 1 } })]))
    })
    const events: DaemonEvent[] = []
    const client = await connect({ onEvent: (event) => events.push(event) })
    await expect(client.request('state')).resolves.toBe('first')
    await client.closed
    expect(events).toHaveLength(1)
  })

  it('reports another protocol version', async () => {
    await fakeEngine(({ id }, socket) =>
      socket.write(json({ id, error: { code: 'protocol_mismatch', message: 'x' } }))
    )
    await expect(connect()).rejects.toMatchObject({
      code: 'protocol_mismatch',
      message: 'O motor em execução é de outra versão. Encerre as sessões e reinicie o motor.'
    })
  })

  it('gives up on an engine that does not answer hello', async () => {
    await fakeEngine(() => {})
    await expect(DaemonClient.connect(endpoint, {}, 100)).rejects.toMatchObject({ code: 'connection_failed' })
  })

  it('closes on a broken frame', async () => {
    await fakeEngine(({ id, method }, socket) => {
      socket.write(method === 'hello' ? helloReply(id) : Buffer.alloc(4))
    })
    const client = await connect()
    await expect(client.request('state')).rejects.toMatchObject({ code: 'connection_lost' })
  })
})
