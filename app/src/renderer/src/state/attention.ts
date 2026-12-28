// Which sessions have an agent and which ones wait for the person.

import type { AgentStatus, Session } from '../../../shared/api'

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

/** The sessions that need the person, the one that waits for longer first. */
export function waitingSessions(sessions: Session[]): Session[] {
  return sessions.filter(({ agent }) => agent?.status === 'needs').sort(byAge)
}

export const waitingCount = (sessions: Session[]): number => waitingSessions(sessions).length

/** The one after `current` among those that wait, going around. */
export function nextWaiting(sessions: Session[], current: number | null): Session | undefined {
  const waiting = waitingSessions(sessions)
  return waiting[(waiting.findIndex(({ id }) => id === current) + 1) % waiting.length]
}

/** If the dot is to be drawn. The session being viewed is about to stop being unread. */
export const showsUnread = ({ id, unread }: Session, viewed: number | null): boolean => unread === true && id !== viewed
