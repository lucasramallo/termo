import { beforeEach, expect, it } from 'vitest'
import type { PluginStates, Result } from '../shared/api'
import type { AgentName, Session } from '../shared/protocol'
import { AgentActivation } from './agent-activation'

const done: Result<void> = { ok: true, value: undefined }
const states: PluginStates = { claude: 'installed', codex: 'installed', 'codex-services': 'available' }

let marked: AgentName[]
let told: AgentName[]
let result: Result<void>
let changes: unknown[]
let activation: AgentActivation

beforeEach(() => {
  marked = []
  told = []
  changes = []
  result = done
  activation = new AgentActivation({
    plugins: {
      states: async () => states,
      install: async () => result,
      remove: async () => result,
      markActive: (agent) => void marked.push(agent)
    },
    onActive: (agent) => void told.push(agent),
    onChange: (...change) => void changes.push(change)
  })
})

const session = (id: number, name: AgentName | null, status: Session['status'] = 'running') =>
  ({ id, status, agent: name && { name, status: 'working', since: 1, detail: null } }) as Session
const update = (...args: Parameters<typeof session>) =>
  activation.receive({ event: 'session.updated', data: session(...args) })

it('tells the first notice of each agent, and again after its state is asked for', async () => {
  update(1, 'claude')
  update(1, 'claude')
  update(2, 'codex')
  update(3, null)
  update(4, 'claude', 'exited')
  expect(told).toEqual(['claude', 'codex'])
  expect(marked).toEqual(['claude', 'claude', 'codex'])
  await expect(activation.states()).resolves.toBe(states)
  update(1, 'claude')
  update(1, 'claude')
  expect(told).toEqual(['claude', 'codex', 'claude'])
})

it.each(['install', 'remove'] as const)('ignores after %s the agents that were already running', async (change) => {
  activation.learn({ projects: [], sessions: [session(1, 'claude'), session(2, 'codex')] })
  update(3, 'claude')
  marked = []
  told = []
  await activation[change]('claude')
  update(1, 'claude')
  update(3, 'claude')
  // A late snapshot does not make them new.
  activation.learn({ projects: [], sessions: [session(1, 'claude')] })
  update(1, 'claude')
  expect([marked, told]).toEqual([[], []])
  update(2, 'codex')
  update(4, 'claude')
  expect(told).toEqual(['codex', 'claude'])
})

it('takes the next agent of the same terminal', async () => {
  update(1, 'claude')
  await activation.remove('claude')
  update(1, null)
  update(1, 'claude')
  expect(told).toEqual(['claude', 'claude'])
})

it('goes on as before after a change that failed, and with another engine', async () => {
  update(1, 'claude')
  result = { ok: false, code: 'agent_failed', message: 'x' }
  await expect(activation.remove('claude')).resolves.toBe(result)
  update(1, 'claude')
  expect(marked).toEqual(['claude', 'claude'])
  result = done
  await activation.remove('claude')
  activation.forget()
  update(1, 'claude')
  expect(marked).toHaveLength(3)
})

it('tells of each change of a plugin, and whether it worked', async () => {
  await activation.install('codex')
  result = { ok: false, code: 'x', message: 'x' }
  await activation.remove('claude')
  expect(changes).toEqual([
    ['codex', 'install', true],
    ['claude', 'remove', false]
  ])
})

it('takes the services of Codex for another plugin, without notices', async () => {
  update(1, 'codex')
  await activation.install('codex-services')
  await activation.remove('codex-services')
  update(1, 'codex')
  expect([marked, told]).toEqual([['codex', 'codex'], ['codex']])
  expect(changes).toEqual([
    ['codex-services', 'install', true],
    ['codex-services', 'remove', true]
  ])
})
