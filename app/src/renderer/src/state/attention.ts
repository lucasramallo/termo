// Which sessions have an agent and which ones wait for the person.

import type { AgentStatus, ServiceRequest, Session } from '../../../shared/api'

const order: (AgentStatus | undefined)[] = ['needs', 'failed', 'working', 'done', 'idle', undefined]

const rank = ({ agent }: Session) => order.indexOf(agent?.status)

/** The one that has been like this for longer comes first. */
const byAge = (a: Session, b: Session) => (a.agent?.since ?? a.createdAt) - (b.agent?.since ?? b.createdAt)

/**
 * The sessions with an agent, by urgency. One opened as an agent counts even if
 * nothing is known of it, until it ends.
 */
export function agentSessions(sessions: Session[]): Session[] {
  return sessions
    .filter(({ kind, status, agent }) => agent || (kind !== 'shell' && kind !== 'service' && status === 'running'))
    .sort((a, b) => rank(a) - rank(b) || byAge(a, b))
}

type Asked = Pick<ServiceRequest, 'sessionId'>[]

/**
 * The sessions that need the person, the one that waits for longer first. One that asks for
 * services does, even if no agent is known in it.
 */
export function waitingSessions(sessions: Session[], requests: Asked = []): Session[] {
  const asks = ({ id }: Session) => requests.some(({ sessionId }) => sessionId === id)
  return sessions.filter((session) => session.agent?.status === 'needs' || asks(session)).sort(byAge)
}

export const waitingCount = (sessions: Session[], requests?: Asked): number => waitingSessions(sessions, requests).length

/** The one after `current` among those that wait, going around. */
export function nextWaiting(sessions: Session[], current: number | null, requests?: Asked): Session | undefined {
  const waiting = waitingSessions(sessions, requests)
  return waiting[(waiting.findIndex(({ id }) => id === current) + 1) % waiting.length]
}

/** If the dot is to be drawn. The session being viewed is about to stop being unread. */
export const showsUnread = ({ id, unread }: Session, viewed: number | null): boolean => unread === true && id !== viewed
