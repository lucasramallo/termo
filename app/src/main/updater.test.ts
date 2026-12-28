import { beforeEach, describe, expect, it } from 'vitest'
import type { Result, UpdateState } from '../shared/api'
import type { EngineInfo } from './daemon-link'
import { argumentsWith, type Intention, intentionOf, Updater, type UpdaterOptions } from './updater'

const done: Result<void> = { ok: true, value: undefined }

describe('the intention to update', () => {
  it('goes to the new window as one argument', () => {
    for (const intention of [undefined, { endSessionsOf: undefined }, { endSessionsOf: 12 }]) {
      const args = argumentsWith(['--a', '--update-engine=7', '--update-engine'], intention)
      expect(args[0]).toBe('--a')
      expect(args).toHaveLength(intention ? 2 : 1)
      expect(intentionOf(args)).toEqual(intention)
    }
  })

  it('agrees to nothing with a process id that is not one', () => {
    for (const value of ['', '0', '-1', '1x', '1e3']) {
      expect(intentionOf([`--update-engine=${value}`])).toEqual({ endSessionsOf: undefined })
    }
    expect(intentionOf(['--update-engines'])).toBeUndefined()
  })
})

describe('Updater', () => {
  let engine: EngineInfo | undefined
  let build: string | undefined
  let running: number
  let replaced: boolean
  let result: Result<void>
  let calls: unknown[][]
  let states: UpdateState[]

  beforeEach(() => {
    engine = { pid: 7, build: 'old', canReplace: true }
    build = 'new'
    running = 1
    replaced = false
    result = done
    calls = []
    states = []
  })

  function make(more: Partial<UpdaterOptions> = {}): Updater {
    const change = (name: string, pid: number) => async (...args: unknown[]) => {
      calls.push([name, ...args])
      if (result.ok) engine = { pid, build: 'new', canReplace: true }
      return result
    }
    return new Updater({
      link: {
        get engine() {
          return engine
        },
        state: async () => ({
          ok: true,
          value: { projects: [], sessions: Array(running).fill({ status: 'running' }) }
        }),
        replace: change('replace', 7),
        restart: change('restart', 8)
      },
      binary: '/app/termod',
      buildOf: async () => build,
      followsEngine: true,
      installation: {
        get replaced() {
          return replaced
        },
        check: async () => replaced
      },
      relaunch: (intention) => void calls.push(['relaunch', intention]),
      onChange: (state) => states.push(state),
      ...more
    })
  }
  const started = async (intention?: Intention, more?: Partial<UpdaterOptions>) => {
    const updater = make(more)
    await updater.start(Promise.resolve(done), intention)
    return updater
  }

  it.each<[string, () => void]>([
    ['is the same', () => (engine!.build = 'new')],
    ['could not tell its build', () => (engine!.build = '')],
    ['is not there', () => (engine = undefined)],
    ['cannot be compared, for the new one does not work', () => (build = undefined)]
  ])('has nothing to say when the engine %s', async (_, arrange) => {
    arrange()
    const updater = await started({ endSessionsOf: 7 })
    expect([updater.state.available, states, calls]).toEqual([false, [], []])
  })

  it('leaves alone the engine of who develops', async () => {
    expect((await started(undefined, { followsEngine: false })).state.available).toBe(false)
  })

  it('replaces an engine from another version, once, however many clicks', async () => {
    const updater = await started()
    expect(states).toEqual([{ available: true, failure: null }])
    expect(calls).toEqual([])
    await expect(Promise.all([updater.update(false), updater.update(false)])).resolves.toEqual([done, done])
    expect(calls).toEqual([['replace', '/app/termod']])
    expect(updater.state).toEqual({ available: false, failure: null })
  })

  it.each([undefined, 'older'])('asks before ending sessions, with a build %s', async (before) => {
    engine = { pid: 7, build: before, canReplace: false }
    const updater = await started()
    await expect(updater.update(false)).resolves.toMatchObject({ ok: false, code: 'sessions_running' })
    expect(calls).toEqual([])
    expect(updater.state).toEqual({ available: true, failure: null })
    await expect(updater.update(true)).resolves.toEqual(done)
    expect(calls).toEqual([['restart']])
  })

  it('does not ask if nothing is running', async () => {
    engine = { pid: 7, build: undefined, canReplace: false }
    running = 0
    await (await started()).update(false)
    expect(calls).toEqual([['restart']])
  })

  it('keeps the reason of a failure, and never ends sessions because of it', async () => {
    result = { ok: false, code: 'update_failed', message: 'Não deu.' }
    const updater = await started()
    await expect(updater.update(true)).resolves.toEqual(result)
    expect(calls).toEqual([['replace', '/app/termod']])
    expect(updater.state).toEqual({ available: true, failure: 'Não deu.' })
    result = done
    await updater.update(false)
    expect(updater.state).toEqual({ available: false, failure: null })
  })

  it('touches nothing if the program that is there does not work', async () => {
    engine = { pid: 7, build: undefined, canReplace: false }
    const updater = await started()
    build = undefined
    await expect(updater.update(true)).resolves.toMatchObject({ ok: false, code: 'update_failed' })
    expect(calls).toEqual([])
  })

  it('opens the window that was installed, once, and leaves the engine to it', async () => {
    build = 'old'
    const updater = await started()
    expect(updater.state.available).toBe(false)
    replaced = true
    build = 'new'
    await updater.check()
    expect(updater.state.available).toBe(true)
    await updater.update(false)
    await updater.update(false)
    expect(calls).toEqual([['relaunch', { endSessionsOf: undefined }]])
  })

  it('brings no intention if the installed engine is the one running', async () => {
    build = 'old'
    replaced = true
    await (await started()).update(true)
    expect(calls).toEqual([['relaunch', undefined]])
  })

  it('asks before the window goes, and brings the answer', async () => {
    engine = { pid: 7, build: undefined, canReplace: false }
    replaced = true
    const updater = await started()
    await expect(updater.update(false)).resolves.toMatchObject({ code: 'sessions_running' })
    expect(calls).toEqual([])
    await updater.update(true)
    expect(calls).toEqual([['relaunch', { endSessionsOf: 7 }]])
  })

  it('finishes what the window before began, only once', async () => {
    result = { ok: false, code: 'update_failed', message: 'Não deu.' }
    const updater = await started({ endSessionsOf: undefined })
    updater.refresh()
    await updater.check()
    expect(calls).toEqual([['replace', '/app/termod']])
    expect(updater.state).toEqual({ available: true, failure: 'Não deu.' })
  })

  it('ends only the sessions that the person agreed to end', async () => {
    engine = { pid: 7, build: undefined, canReplace: false }
    const updater = await started({ endSessionsOf: 6 })
    expect(calls).toEqual([])
    expect(updater.state).toEqual({ available: true, failure: null })
    await started({ endSessionsOf: 7 })
    expect(calls).toEqual([['restart']])
  })

  it('does nothing without a connection', async () => {
    const updater = make()
    await updater.start(Promise.resolve({ ok: false, code: 'connection_failed', message: 'x' }), { endSessionsOf: 7 })
    expect(calls).toEqual([])
  })
})
