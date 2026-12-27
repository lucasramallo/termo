import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionStatus } from '../shared/api'
import type { DaemonEvent, EngineSnapshot, Project, Session } from '../shared/protocol'
import { DaemonLink } from './daemon-link'
import { ensureDaemon } from './daemon-process'
import { binary, failingBinary, type Sandbox, sandbox, stop, until } from './test-support/engine'

let box: Sandbox
let engineBinary: string
let statuses: ConnectionStatus[]
let events: DaemonEvent[]
let states: EngineSnapshot[]
let outputs: number[]
let link: DaemonLink

beforeEach(() => {
  box = sandbox()
  engineBinary = binary
  statuses = []
  events = []
  states = []
  outputs = []
  link = new DaemonLink({
    connect: async (handlers) => {
      const client = await ensureDaemon({ binary: engineBinary, env: box.env, handlers })
      box.track(client.pid)
      return client
    },
    onStatus: (status) => statuses.push(status),
    onEvent: (event) => events.push(event),
    onState: (state) => states.push(state),
    onOutput: (id) => outputs.push(id)
  })
})

afterEach(async () => {
  link.close()
  await box.dispose()
})

async function openShell(): Promise<Session> {
  const project = await link.request<Project>('project.add', { path: box.root })
  const created = await link.request<Session>('session.create', {
    projectId: (project as { ok: true; value: Project }).value.id,
    kind: 'shell',
    cols: 80,
    rows: 24
  })
  return (created as { ok: true; value: Session }).value
}

describe('DaemonLink', () => {
  it('makes state() wait for the first connection', async () => {
    void link.connect()
    const value = { projects: [], sessions: [], settings: { codexOwnProcess: true } }
    await expect(link.state()).resolves.toEqual({ ok: true, value })
    expect(states).toEqual([value])
    expect(link.status).toBe('connected')
    expect(statuses).toEqual(['connected'])
  })

  it('returns a failed first connection as an error, without reporting lost, and can restart', async () => {
    engineBinary = failingBinary
    void link.connect()
    await expect(link.state()).resolves.toMatchObject({ ok: false, code: 'connection_failed' })
    expect(link.status).toBe('connecting')
    expect(statuses).toEqual([])

    engineBinary = binary
    await expect(link.connect()).resolves.toMatchObject({ ok: true })
    expect(link.status).toBe('connected')
    await expect(link.state()).resolves.toMatchObject({ ok: true })
  })

  it('reports lost, refuses requests and only comes back when asked', async () => {
    await link.connect()
    const first = link.pid!
    await stop(first)
    await until(() => link.status === 'lost', 'the loss')
    await expect(link.request('state')).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
    await expect(link.state()).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
    expect(link.pid).toBeUndefined()

    await expect(Promise.all([link.connect(), link.connect()])).resolves.toMatchObject([{ ok: true }, { ok: true }])
    expect(link.pid).not.toBe(first)
    expect(statuses).toEqual(['connected', 'lost', 'connecting', 'connected'])
  })

  it('stays lost when the restart fails', async () => {
    await link.connect()
    await stop(link.pid!)
    await until(() => link.status === 'lost', 'the loss')
    engineBinary = failingBinary
    await expect(link.connect()).resolves.toMatchObject({ ok: false, code: 'connection_failed' })
    expect(link.status).toBe('lost')
  })

  it('passes output only of attached sessions, and detaches them all', async () => {
    await link.connect()
    const session = await openShell()
    await link.attach(session.id)
    link.input(session.id, Buffer.from('echo one\r'))
    await until(() => outputs.length > 0, 'output')

    link.detachAll()
    // A later request is answered after the detach was processed.
    await link.state()
    outputs = []
    link.input(session.id, Buffer.from('exit\r'))
    await until(
      () => events.some((event) => event.event === 'session.updated' && event.data.status === 'exited'),
      'the end of the shell',
      12000
    )
    expect(outputs).toEqual([])
  })

  it('ignores what has no answer while disconnected, and keeps nothing for later', async () => {
    link.input(1, Buffer.from('x'))
    link.resize(1, 10, 10)
    link.seen(1)
    link.ack(1, 0)
    link.detach(1)
    link.detachAll()
    await expect(link.attach(1)).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
  })
})
