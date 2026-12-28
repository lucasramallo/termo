import { expect, it } from 'vitest'
import type { AgentStatus, Session } from '../../../shared/api'
import { session, withAgent } from '../test-support/fake-termo'
import { agentSessions, nextWaiting, showsUnread, waitingCount } from './attention'

const agent = (id: number, status: AgentStatus, since: number, more: Partial<Session> = {}) =>
  session(id, 'p', { ...withAgent(status, { since }), ...more })
const ids = (sessions: Session[]) => sessions.map(({ id }) => id)

const sessions = [
  session(1, 'p'),
  agent(2, 'idle', 1),
  session(3, 'p', { kind: 'claude' }),
  agent(4, 'done', 1),
  agent(5, 'working', 1),
  agent(6, 'needs', 9),
  agent(7, 'failed', 1, { status: 'exited', kind: 'codex' }),
  agent(8, 'needs', 5),
  session(9, 'p', { kind: 'claude', status: 'exited', agent: null }),
  session(10, 'p', { kind: 'service', serviceId: 's' })
]

it('lists the agents by urgency, and then by how long they have been like that', () => {
  expect(ids(agentSessions(sessions))).toEqual([8, 6, 7, 5, 4, 2, 3])
  // An engine from before the update sends no `agent`.
  expect(ids(agentSessions([session(1, 'p'), session(2, 'p', { kind: 'codex' })]))).toEqual([2])
})

it('counts and goes around the ones that wait', () => {
  expect(waitingCount(sessions)).toBe(2)
  expect([null, 8, 6, 1].map((current) => nextWaiting(sessions, current)?.id)).toEqual([8, 6, 8, 8])
  expect(waitingCount([session(1, 'p')])).toBe(0)
  expect(nextWaiting([session(1, 'p')], 1)).toBeUndefined()
})

it('counts a session that asks for services, whatever is known of its agent', () => {
  const asks = [{ sessionId: 1 }, { sessionId: 6 }]
  expect(waitingCount(sessions, asks)).toBe(3)
  expect(nextWaiting(sessions, null, [{ sessionId: 1 }])).toBeDefined()
  expect(nextWaiting([session(1, 'p')], null, asks)?.id).toBe(1)
})

it('draws no dot for the session being viewed', () => {
  const unread = session(1, 'p', { unread: true })
  expect([showsUnread(unread, null), showsUnread(unread, 2), showsUnread(unread, 1)]).toEqual([true, true, false])
  expect(showsUnread(session(1, 'p'), null)).toBe(false)
})
