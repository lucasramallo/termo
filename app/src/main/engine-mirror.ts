// What the engine last told, to find out what happened while nobody was
// connected to it: a new program took its place, with the same sessions.

import type { AgentStatus, DaemonEvent, EngineSnapshot, Session } from '../shared/protocol'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Those that call for the person. */
const calling: AgentStatus[] = ['needs', 'done', 'failed']

export class EngineMirror {
  /** Undefined until there is a first state: before it nobody has anything to catch up with. */
  private known: EngineSnapshot | undefined

  learn(state: EngineSnapshot): void {
    this.known = state
  }

  forget(): void {
    this.known = undefined
  }

  receive({ event, data }: DaemonEvent): void {
    const { known } = this
    if (!known) return
    const { projects, sessions } = known
    const upsert = <T extends { id: unknown }>(list: T[], item: T) =>
      list.some(({ id }) => id === item.id) ? list.map((old) => (old.id === item.id ? item : old)) : [...list, item]
    switch (event) {
      case 'project.added':
        this.known = { ...known, projects: upsert(projects, data) }
        break
      case 'projects.updated':
        this.known = { ...known, projects: data.projects }
        break
      case 'project.removed':
        this.known = {
          ...known,
          projects: projects.filter(({ id }) => id !== data.id),
          sessions: sessions.filter(({ projectId }) => projectId !== data.id)
        }
        break
      case 'session.created':
      case 'session.updated':
        // They are never in a state, so they would look closed.
        if (data.kind === 'logs') break
        this.known = { ...known, sessions: upsert(sessions, data) }
        break
      case 'session.closed':
        this.known = { ...known, sessions: sessions.filter(({ id }) => id !== data.id) }
        break
      case 'settings.updated':
        this.known = { ...known, settings: data }
        break
      case 'limits.updated':
        this.known = { ...known, limits: data.limits }
        break
      case 'services.updated':
        this.known = { ...known, services: data.services }
        break
      case 'containers.updated':
        this.known = { ...known, containers: data.containers }
        break
      case 'environments.updated':
        this.known = { ...known, environments: data.environments }
        break
      case 'environment.progress':
        this.known = { ...known, environmentProgress: upsert(known.environmentProgress ?? [], data) }
        break
      case 'requests.updated':
        this.known = { ...known, requests: data.requests }
        break
      case 'detected.updated':
        this.known = { ...known, detected: data.detected }
        break
    }
  }

  /** The events that lead from what was known to `now`, in the order of the engine. */
  catchUp(now: EngineSnapshot): DaemonEvent[] {
    const { known } = this
    this.known = now
    if (!known) return []
    const events: DaemonEvent[] = []
    for (const { id } of known.sessions) {
      if (!now.sessions.some((session) => session.id === id)) events.push({ event: 'session.closed', data: { id } })
    }
    for (const { id } of known.projects) {
      if (!now.projects.some((project) => project.id === id)) events.push({ event: 'project.removed', data: { id } })
    }
    if (!same(known.projects, now.projects)) {
      events.push({ event: 'projects.updated', data: { projects: now.projects } })
    }
    // Before the sessions that they have.
    if (now.services && !same(known.services, now.services)) {
      events.push({ event: 'services.updated', data: { services: now.services } })
    }
    for (const session of now.sessions) {
      const before = known.sessions.find(({ id }) => id === session.id)
      if (!before) events.push({ event: 'session.created', data: session })
      else if (!same(before, session)) events.push({ event: 'session.updated', data: session })
      const status = newCall(before, session)
      if (status) events.push({ event: 'session.attention', data: { id: session.id, status } })
    }
    if (now.settings && !same(known.settings, now.settings)) {
      events.push({ event: 'settings.updated', data: now.settings })
    }
    if (now.containers && !same(known.containers, now.containers)) {
      events.push({ event: 'containers.updated', data: { containers: now.containers } })
    }
    if (now.environments && !same(known.environments, now.environments)) {
      events.push({ event: 'environments.updated', data: { environments: now.environments } })
    }
    for (const progress of now.environmentProgress ?? []) {
      const before = known.environmentProgress?.find(({ id }) => id === progress.id)
      if (!same(before, progress)) events.push({ event: 'environment.progress', data: progress })
    }
    if (now.requests && !same(known.requests, now.requests)) {
      events.push({ event: 'requests.updated', data: { requests: now.requests } })
    }
    if (now.detected && !same(known.detected, now.detected)) {
      events.push({ event: 'detected.updated', data: { detected: now.detected } })
    }
    if (now.limits && !same(known.limits, now.limits)) {
      events.push({ event: 'limits.updated', data: { limits: now.limits } })
    }
    return events
  }
}

/** The status with which a session called for the person since `before`, if it did. */
function newCall(before: Session | undefined, { agent, unread }: Session): AgentStatus | undefined {
  if (!unread || !agent || !calling.includes(agent.status)) return undefined
  const told = before?.unread && before.agent?.status === agent.status && before.agent.since === agent.since
  return told ? undefined : agent.status
}
