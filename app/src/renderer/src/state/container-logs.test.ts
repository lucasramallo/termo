import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Container, Result, Session } from '../../../shared/api'
import { container, session } from '../test-support/fake-termo'
import { type ContainerLog, type ContainerLogs, createContainerLogs } from './container-logs'

const stopped = { state: 'exited', exitCode: 0 } as const
let target: Container | undefined
let onScreen: boolean
let logs: ContainerLogs
let shown: (ContainerLog | null)[]
let opened: string[]
let closed: number[]
/** The answers that were not given yet. */
let answers: ((result: Result<Session>) => void)[]

beforeEach(() => {
  vi.useFakeTimers()
  target = container('db', 'p')
  onScreen = true
  shown = []
  opened = []
  closed = []
  answers = []
  logs = createContainerLogs({
    target: () => target,
    onScreen: () => onScreen,
    open: (id) => {
      opened.push(id)
      return new Promise((resolve) => answers.push(resolve))
    },
    close: (id) => closed.push(id),
    // As the store does.
    show: (log) => {
      shown.push(log)
      logs.update()
    }
  })
})
afterEach(() => {
  logs.forget()
  vi.useRealTimers()
})

const log = (id: number, more: Partial<Session> = {}) => session(id, 'p', { kind: 'logs', ...more })
async function answer(result: Session | string): Promise<void> {
  answers.shift()!(
    typeof result === 'string' ? { ok: false, code: 'docker_failed', message: result } : { ok: true, value: result }
  )
  await vi.advanceTimersByTimeAsync(0)
}
const end = (id: number) => logs.receive({ event: 'session.updated', data: log(id, { status: 'exited', exitCode: 0 }) })
const close = (id: number) => logs.receive({ event: 'session.closed', data: { id } })
function change(more: Partial<Container>): void {
  target = { ...target!, ...more }
  logs.update()
}
const now = () => shown.at(-1)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

it('opens the log of the one to show, once', async () => {
  logs.update()
  logs.update()
  expect([opened, now()]).toEqual([['infra/db/1'], { id: 'infra/db/1', session: null, failure: null }])
  await answer(log(5))
  expect(now()!.session!.id).toBe(5)
  logs.update()
  await pass(60_000)
  expect(opened).toHaveLength(1)
})

it('shows only the last one chosen, and ends those that come late', async () => {
  logs.update()
  target = container('api', 'p')
  logs.update()
  target = container('db', 'p')
  logs.update()
  expect(opened).toEqual(['infra/db/1', 'infra/api/1', 'infra/db/1'])
  await answer(log(5))
  await answer(log(6))
  expect([now()!.session, closed]).toEqual([null, [5, 6]])
  await answer(log(7))
  expect([now()!.session!.id, closed]).toEqual([7, [5, 6]])
})

it('ends the one that comes after the person left', async () => {
  logs.update()
  target = undefined
  logs.update()
  expect(now()).toBeNull()
  await answer(log(5))
  expect([now(), closed]).toEqual([null, [5]])
})

it('takes the events that come before the answer', async () => {
  target = container('db', 'p', stopped)
  logs.update()
  end(5)
  end(99)
  await answer(log(5))
  expect(now()!.session).toMatchObject({ id: 5, status: 'exited' })
  await pass(60_000)
  expect(opened).toHaveLength(1)
})

it('opens nothing while it is out of sight, and looks again for one that nobody saw', async () => {
  onScreen = false
  logs.update()
  expect(opened).toEqual([])
  onScreen = true
  logs.update()
  onScreen = false
  logs.update()
  await answer(log(5))
  await pass(10_000)
  close(5)
  await pass(60_000)
  expect([opened.length, now()!.session]).toEqual([1, null])
  onScreen = true
  logs.update()
  expect(opened).toHaveLength(2)
})

describe('when the log ends', () => {
  beforeEach(async () => {
    logs.update()
    await answer(log(5))
    await pass(10_000)
  })

  it('stays as it is until the container runs again', async () => {
    end(5)
    change(stopped)
    await pass(60_000)
    expect([opened.length, now()!.session!.id]).toEqual([1, 5])
    change({ state: 'running' })
    expect(opened).toHaveLength(2)
    // What was there is not gone meanwhile.
    expect(now()!.session!.id).toBe(5)
    await answer(log(6))
    expect(now()!.session!.id).toBe(6)
  })

  it('knows that the container stopped from before', async () => {
    change(stopped)
    end(5)
    change({ state: 'running' })
    expect(opened).toHaveLength(2)
  })

  it('waits for the news of the container, which may be that it already runs again', async () => {
    end(5)
    await pass(500)
    // Something else does not make it wait more.
    logs.update()
    expect(opened).toHaveLength(1)
    await pass(501)
    expect(opened).toHaveLength(2)
  })

  it('does not try between two tries of Docker', async () => {
    end(5)
    change({ state: 'restarting' })
    await pass(60_000)
    expect(opened).toHaveLength(1)
  })

  it('waits longer each time for one that keeps ending', async () => {
    const times: number[] = []
    for (let id = 5; id < 15; id += 1) {
      end(id)
      const start = performance.now()
      while (answers.length === 0) await pass(100)
      times.push(Math.round((performance.now() - start) / 1000))
      await answer(log(id + 1))
    }
    expect(times).toEqual([1, 1, 1, 2, 4, 8, 16, 30, 30, 30])
    // One that lasts makes up for it.
    await pass(10_000)
    end(15)
    await pass(1100)
    expect(answers).toHaveLength(1)
  })

  it('opens another in the place of one that was closed or could not be attached to', async () => {
    close(5)
    expect(opened).toHaveLength(2)
    await answer(log(6))
    logs.lose(5)
    expect(now()!.session!.id).toBe(6)
    logs.lose(6)
    expect([now()!.session, opened.length]).toEqual([null, 3])
  })
})

describe('a failure', () => {
  beforeEach(async () => {
    logs.update()
    await answer('No such container.')
  })

  it('is told, and tried again only when asked', async () => {
    expect(now()).toEqual({ id: 'infra/db/1', session: null, failure: 'No such container.' })
    logs.update()
    await pass(60_000)
    expect(opened).toHaveLength(1)
    logs.retry()
    logs.retry()
    expect([opened.length, now()!.failure]).toEqual([2, null])
  })

  it('is over when the container runs again', () => {
    change(stopped)
    expect(opened).toHaveLength(1)
    change({ state: 'running' })
    expect([opened.length, now()!.failure]).toEqual([2, null])
  })
})

it('has nothing to do with a new engine, whose sessions have the same ids', async () => {
  logs.update()
  logs.forget()
  target = undefined
  await answer(log(5))
  expect(closed).toEqual([])
  target = container('db', 'p')
  logs.update()
  await answer(log(5))
  expect(now()!.session!.id).toBe(5)
})
