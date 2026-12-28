// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentLimits, CodexLimits } from '../../../shared/api'
import { FakeTermo, project, projectsIn, session, withAgent } from '../test-support/fake-termo'
import { createStore, type Store } from './store'

let termo: FakeTermo
let store: Store
const state = () => store.getState()
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}
const limits = (agent: 'claude' | 'codex', percentUsed: number): AgentLimits => ({
  agent,
  windows: [{ minutes: 300, kind: 'five_hour', percentUsed, resetsAt: null }],
  readAt: 1
})

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  termo = new FakeTermo()
  termo.projects = [project('p')]
  termo.sessions = [session(1, 'p')]
  termo.layout = { version: 1, projectId: 'p', open: ['p'], panes: { p: [1] }, split: 0.5 }
})
afterEach(() => {
  store.stop()
  vi.restoreAllMocks()
})
async function start() {
  store = createStore(termo)
  store.start()
  await flush()
  expect(state().phase).toBe('ready')
}

describe('the Monitor', () => {
  it('opens and goes back to the project, asking for the focus', async () => {
    await start()
    store.actions.toggleMonitor()
    expect(state().view).toBe('monitor')
    expect([termo.called('refreshCodexLimits'), termo.called('pluginStates')]).toEqual([[[]], [[]]])
    const { focusRequest } = state()
    store.actions.toggleMonitor()
    expect(state()).toMatchObject({ view: 'project', focusRequest: focusRequest + 1 })
  })

  it('changes places with Agora', async () => {
    await start()
    store.actions.toggleNow()
    store.actions.toggleMonitor()
    expect(state().view).toBe('monitor')
    store.actions.toggleNow()
    expect(state().view).toBe('now')
  })

  it('sees no session, and stays with another area or another project gone', async () => {
    termo.projects = projectsIn({ p: 'casa', q: 'trabalho' })
    termo.layout = { ...termo.layout!, area: 'casa' }
    await start()
    store.actions.openMonitor()
    termo.update(1, { ...withAgent('needs'), unread: true })
    expect(termo.called('seen')).toEqual([])
    store.actions.chooseArea('trabalho')
    expect([state().view, state().layout.area]).toEqual(['monitor', 'trabalho'])
    termo.changeArea({ name: 'trabalho', projects: ['q', 'p'] })
    expect([state().view, state().layout.area]).toEqual(['monitor', 'trabalho'])
  })

  it('waits for the engine', () => {
    store = createStore(termo)
    store.actions.openMonitor()
    expect([state().view, termo.calls]).toEqual(['project', []])
  })
})

describe('limits', () => {
  it('are those of the engine, which tells of the new ones', async () => {
    termo.limits = [limits('claude', 10)]
    await start()
    expect(state().limits).toEqual([limits('claude', 10)])
    termo.emit({ event: 'limits.updated', data: { limits: [limits('claude', 20)] } })
    expect(state().limits).toEqual([limits('claude', 20)])
  })

  it('are not known by an engine from before them', async () => {
    await start()
    expect(state().limits).toBeNull()
  })

  it('of Codex come by themselves, and then as they are read', async () => {
    termo.codex = { status: 'read', limits: limits('codex', 5) }
    await start()
    expect(state().codexLimits).toEqual(termo.codex)
    termo.readCodexLimits({ status: 'failed', limits: limits('codex', 5) })
    expect(state().codexLimits.status).toBe('failed')
  })

  it('of Codex do not go back to an answer from before an event', async () => {
    const newer: CodexLimits = { status: 'read', limits: limits('codex', 50) }
    termo.codexLimits = async () => {
      termo.readCodexLimits(newer)
      return { ok: true, value: { status: 'unread', limits: null } }
    }
    await start()
    expect(state().codexLimits).toEqual(newer)
  })
})
