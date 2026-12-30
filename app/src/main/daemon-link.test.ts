import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionStatus } from '../shared/api'
import type { DaemonEvent, EngineSnapshot, Project, Session } from '../shared/protocol'
import { DaemonLink, type LinkOptions } from './daemon-link'
import { buildOf, endDaemon, ensureDaemon, findDaemon } from './daemon-process'
import {
  binary,
  brokenBuild,
  failingBinary,
  isAlive,
  otherBuild,
  type Sandbox,
  sandbox,
  startOldEngine,
  stop,
  until
} from './test-support/engine'

let box: Sandbox
let engineBinary: string
let statuses: ConnectionStatus[]
let events: DaemonEvent[]
let states: EngineSnapshot[]
let outputs: number[]
let received: { offset: number; data: Buffer }[]
let link: DaemonLink

beforeEach(() => {
  box = sandbox()
  engineBinary = binary
  statuses = []
  events = []
  states = []
  outputs = []
  received = []
  link = makeLink({ resumeMs: 1500 })
})

const makeLink = (limits: LinkOptions['limits']) =>
  new DaemonLink({
    connect: async (handlers) => {
      const client = await ensureDaemon({ binary: engineBinary, env: box.env, handlers })
      box.track(client.pid)
      return client
    },
    reconnect: (handlers, timeoutMs, goOn) => findDaemon(box.env, handlers, timeoutMs, goOn),
    end: (client) => endDaemon(client, box.env, 1500),
    limits,
    onStatus: (status) => statuses.push(status),
    onEvent: (event) => events.push(event),
    onState: (state) => states.push(state),
    onOutput: (id, offset, data) => {
      outputs.push(id)
      received.push({ offset, data: Buffer.from(data) })
    }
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
    const settings = { codexOwnProcess: true, autoServices: false }
    const lists = { projects: [], sessions: [], services: [], containers: [], limits: [] }
    const value = { ...lists, settings, canResume: true, environments: [], environmentProgress: [], requests: [], detected: [] }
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

  it.skipIf(process.platform !== 'linux')('measures only while asked to and in sight, also with the next engine', async () => {
    const samples = () => events.filter(({ event }) => event === 'monitor.sample').length
    await link.connect()
    await expect(link.watchMonitor(true)).resolves.toMatchObject({ ok: true })
    await until(() => samples() > 0, 'a sample')

    link.hideMonitor(true)
    // Answered after the request to stop, so nothing comes later.
    await link.state()
    let before = samples()
    link.hideMonitor(false)
    await until(() => samples() > before, 'a sample')

    await stop(link.pid!)
    await until(() => link.status === 'lost', 'the loss')
    before = samples()
    await link.connect()
    await until(() => samples() > before, 'a sample')
    link.detachAll()
    await expect(link.state()).resolves.toMatchObject({ ok: true })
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

describe('updating the engine', () => {
  const at = (name: string) => join(box.root, name)
  const type = (id: number, text: string) => link.input(id, Buffer.from(text))
  const file = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : '')
  const canReplace = process.platform === 'linux'

  describe.runIf(canReplace)('with one that can be replaced', () => {
    it('keeps the process, the sessions and what is typed meanwhile, in order and only once', async () => {
      await link.connect()
      const { pid, build } = link.engine!
      const { id } = await openShell()
      await link.state()
      await link.attach(id)
      type(id, 'echo $$ > before\n')
      await until(() => file('before').endsWith('\n'), 'the pid of the shell')

      const other = otherBuild(at('other'))
      const updated = link.replace(other)
      expect([link.status, link.pid, link.engine]).toEqual(['updating', pid, undefined])
      const lines = Array.from({ length: 50 }, (_, line) => String(line))
      for (const line of lines) type(id, `echo ${line} >> typed\n`)
      link.resize(id, 91, 31)
      await expect(updated).resolves.toEqual({ ok: true, value: undefined })
      type(id, 'echo $$ > after\n')
      await until(() => file('after').endsWith('\n'), 'the shell')

      expect(file('typed')).toBe(lines.map((line) => `${line}\n`).join(''))
      expect(file('after')).toBe(file('before'))
      expect(link.engine).toMatchObject({ pid, build: await buildOf(other) })
      expect(link.engine!.build).not.toBe(build)
      expect(statuses).toEqual(['connected', 'updating', 'connected'])
      await expect(link.state()).resolves.toMatchObject({ value: { sessions: [{ id, cols: 91, rows: 31 }] } })
    })

    it('goes on with the output where it was, past what the engine sends without an acknowledgement', async () => {
      await link.connect()
      const { id } = await openShell()
      await link.state()
      const replay = await link.attach(id)
      let end = (replay as { value: { replayEnd: number } }).value.replayEnd
      const all: Buffer[] = []
      // As the window does: drops what it already had, and tells what was new.
      const drain = () => {
        for (const { offset, data } of received.splice(0)) {
          expect(offset).toBeLessThanOrEqual(end)
          const fresh = data.subarray(end - offset)
          if (fresh.length === 0) continue
          all.push(fresh)
          end += fresh.length
          link.ack(id, end)
        }
      }
      const text = () => Buffer.concat(all).toString()
      const fill = async (letter: string, mark: string) => {
        type(id, `head -c 900000 /dev/zero | tr '\\0' ${letter}; echo ${mark.slice(0, 1)}''${mark.slice(1)}\n`)
        await until(() => (drain(), text().includes(mark)), mark)
      }
      await fill('x', 'first')
      await expect(link.replace(otherBuild(at('other')))).resolves.toMatchObject({ ok: true })
      await fill('y', 'second')
      await fill('z', 'third')
      for (const letter of 'xyz') expect(text().match(new RegExp(`${letter}{900000}`, 'g'))).toHaveLength(1)
      expect(events.some(({ event }) => event === 'session.skipped')).toBe(false)
    })

    it('waits for a session that is being created, and answers what is asked meanwhile', async () => {
      await link.connect()
      const { projectId } = await openShell()
      const params = { projectId, kind: 'shell', cols: 80, rows: 24 }
      const created = link.request<Session>('session.create', params)
      const updated = link.replace(otherBuild(at('other')))
      const later = link.request<Session>('session.create', params)
      await expect(Promise.all([created, updated, later])).resolves.toMatchObject([
        { ok: true, value: { id: 2 } },
        { ok: true },
        { ok: true, value: { id: 3 } }
      ])
    })

    it.each([
      ['refuses the test', () => brokenBuild(at('broken'))],
      ['is not there', () => at('missing')]
    ])('changes nothing when the new program %s', async (_, make) => {
      await link.connect()
      const { pid, build } = link.engine!
      const { id } = await openShell()
      const updated = link.replace(make())
      type(id, 'echo kept > typed\n')
      await expect(updated).resolves.toMatchObject({ ok: false, code: 'update_failed' })
      expect(link.engine).toMatchObject({ pid, build })
      expect(link.status).toBe('connected')
      await until(() => file('typed') === 'kept\n', 'what was typed')
    })

    it('fails when the engine that comes back is the same', async () => {
      await link.connect()
      const { pid } = link.engine!
      await expect(link.replace(engineBinary)).resolves.toMatchObject({ ok: false, code: 'update_failed' })
      expect([link.status, link.pid]).toEqual(['connected', pid])
    })

    it('is lost when the engine dies on the way, and nothing typed is left for the next one', async () => {
      await link.connect()
      const { id } = await openShell()
      const updated = link.replace(brokenBuild(at('deadly'), 'kill -9 $PPID; exit 1'))
      type(id, 'echo wrong > typed\n')
      const waiting = link.request('session.close', { id })
      await expect(updated).resolves.toMatchObject({ ok: false })
      await expect(waiting).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
      expect(statuses).toEqual(['connected', 'updating', 'lost'])

      await expect(link.connect()).resolves.toMatchObject({ ok: true })
      expect((await openShell()).id).toBe(id)
      type(id, 'echo right > other\n')
      await until(() => file('other') === 'right\n', 'the next shell')
      expect(file('typed')).toBe('')
    })

    /** Another build, that does `body` before it goes on as the engine. */
    const lateBuild = (body: string) => {
      const other = otherBuild(at('other'))
      const script = `#!/bin/sh\nif [ "$1" = serve ]; then : > '${at('asked')}'; ${body}; fi\nexec '${other}' "$@"\n`
      writeFileSync(at('late'), script, { mode: 0o755 })
      return at('late')
    }

    it('waits for an engine that takes long to answer, while its process is alive', async () => {
      link = makeLink({ resumeMs: 1 })
      await link.connect()
      const { pid } = link.engine!
      const { id } = await openShell()
      const updated = link.replace(lateBuild(`n=0; while [ ! -e '${at('go')}' ] && [ $n -lt 500 ]; do sleep 0.01; n=$((n + 1)); done`))
      type(id, 'echo kept > typed\n')
      await until(() => existsSync(at('asked')), 'the new engine')
      expect(statuses).toEqual(['connected', 'updating'])
      writeFileSync(at('go'), '')
      await expect(updated).resolves.toEqual({ ok: true, value: undefined })
      expect([link.pid, statuses]).toEqual([pid, ['connected', 'updating', 'connected']])
      await until(() => file('typed') === 'kept\n', 'what was typed')
    })

    it('does not wait for one whose process is gone', async () => {
      link = makeLink({ resumeMs: 1, patienceMs: 600_000 })
      await link.connect()
      await expect(link.replace(lateBuild('exit 1'))).resolves.toMatchObject({ ok: false })
      expect(statuses).toEqual(['connected', 'updating', 'lost'])
    })

    it('gives up on one that is alive and never answers', async () => {
      link = makeLink({ resumeMs: 1, patienceMs: 300 })
      await link.connect()
      const { pid } = link.engine!
      try {
        await expect(link.replace(lateBuild('exec sleep 60'))).resolves.toMatchObject({ ok: false })
        expect(statuses).toEqual(['connected', 'updating', 'lost'])
        expect(isAlive(pid)).toBe(true)
      } finally {
        // It has the signals blocked, as the engine leaves them for the next one.
        process.kill(pid, 'SIGKILL')
      }
    })

    it('refuses a second update during the first', async () => {
      await link.connect()
      const updated = link.replace(otherBuild(at('other')))
      await expect(link.replace(at('missing'))).resolves.toMatchObject({ ok: false, code: 'busy' })
      await expect(updated).resolves.toMatchObject({ ok: true })
    })

    it('leaves alone the sessions of a window that is gone meanwhile', async () => {
      await link.connect()
      const { id } = await openShell()
      await link.attach(id)
      const updated = link.replace(otherBuild(at('other')))
      link.detachAll()
      await expect(updated).resolves.toMatchObject({ ok: true })
      await link.state()
      outputs = []
      type(id, 'echo x > typed\n')
      await until(() => file('typed') === 'x\n', 'the shell')
      await link.state()
      expect(outputs).toEqual([])
    })
  })

  // The signal of Windows gives a program no choice.
  describe.runIf(process.platform !== 'win32')('with one from before', () => {
    it('ends it and starts another, which gets nothing of what was typed', async () => {
      const old = await startOldEngine(box.env)
      box.track(old)
      await link.connect()
      expect(link.engine).toMatchObject({ pid: old, build: undefined, canReplace: false })
      const updated = link.restart()
      type(1, 'x')
      const waiting = link.request('session.close', { id: 1 })
      await expect(updated).resolves.toMatchObject({ ok: true })
      await expect(waiting).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
      expect(isAlive(old)).toBe(false)
      expect(link.engine).toMatchObject({ build: await buildOf(binary) })
      expect(statuses).toEqual(['connected', 'updating', 'connecting', 'connected'])
    })

    it('goes on with one that does not end', async () => {
      const old = await startOldEngine({ ...box.env, OLD_ENGINE_STAYS: '1' })
      try {
        await link.connect()
        await expect(link.restart()).resolves.toMatchObject({ ok: false, code: 'update_failed' })
        expect([link.status, link.pid]).toEqual(['connected', old])
      } finally {
        process.kill(old, 'SIGKILL')
      }
    })

    it('is lost when the next one does not start', async () => {
      box.track(await startOldEngine(box.env))
      await link.connect()
      engineBinary = failingBinary
      await expect(link.restart()).resolves.toMatchObject({ ok: false, code: 'connection_failed' })
      expect(statuses).toEqual(['connected', 'updating', 'connecting', 'lost'])
    })
  })
})
