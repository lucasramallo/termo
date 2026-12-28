import { describe, expect, it } from 'vitest'
import type { AgentStatus, EngineSnapshot, Session } from '../shared/protocol'
import { EngineMirror } from './engine-mirror'

const project = (id: string) => ({ id, name: id, path: `/${id}`, color: '#fff' })
const session = (id: number, more: Partial<Session> = {}): Session => ({
  id,
  projectId: 'p',
  kind: 'shell',
  title: `sessão ${id}`,
  cwd: '/p',
  status: 'running',
  exitCode: null,
  cols: 80,
  rows: 24,
  createdAt: 1,
  agent: null,
  unread: false,
  ...more
})
const calling = (status: AgentStatus, since = 1): Partial<Session> => ({
  agent: { name: 'claude', status, since, detail: null },
  unread: true
})
const snapshot = (sessions: Session[], more: Partial<EngineSnapshot> = {}): EngineSnapshot => ({
  projects: [project('p')],
  sessions,
  ...more
})

describe('EngineMirror', () => {
  it('has nothing to tell before a first state, nor without a change', () => {
    const mirror = new EngineMirror()
    const waiting = snapshot([session(1, calling('needs'))])
    expect(mirror.catchUp(waiting)).toEqual([])
    expect(mirror.catchUp(structuredClone(waiting))).toEqual([])
    mirror.forget()
    expect(mirror.catchUp(snapshot([]))).toEqual([])
  })

  it('tells what changed, after the events that had already come', () => {
    const mirror = new EngineMirror()
    mirror.learn(snapshot([session(1), session(2)], { settings: { codexOwnProcess: true } }))
    mirror.receive({ event: 'session.updated', data: session(1, { title: 'nova' }) })
    mirror.receive({ event: 'session.created', data: session(3) })
    const exited = session(3, { status: 'exited', exitCode: 0 })
    const now = {
      projects: [project('p'), project('q')],
      sessions: [session(1, { title: 'nova' }), exited, session(4)],
      settings: { codexOwnProcess: false },
      limits: [],
      services: [{ id: 's', projectId: 'p', name: 'api', command: 'x' }]
    }
    expect(mirror.catchUp(now)).toEqual([
      { event: 'session.closed', data: { id: 2 } },
      { event: 'projects.updated', data: { projects: now.projects } },
      { event: 'services.updated', data: { services: now.services } },
      { event: 'session.updated', data: exited },
      { event: 'session.created', data: session(4) },
      { event: 'settings.updated', data: now.settings },
      { event: 'limits.updated', data: { limits: [] } }
    ])
  })

  it('tells of the services only what is not known yet', () => {
    const mirror = new EngineMirror()
    const services = [{ id: 's', projectId: 'p', name: 'api', command: 'x' }]
    mirror.learn(snapshot([], { services: [] }))
    mirror.receive({ event: 'services.updated', data: { services } })
    expect(mirror.catchUp(snapshot([], { services: structuredClone(services) }))).toEqual([])
    expect(mirror.catchUp(snapshot([], { services: [] }))).toEqual([
      { event: 'services.updated', data: { services: [] } }
    ])
  })

  it('tells of the containers, and never of their logs', () => {
    const mirror = new EngineMirror()
    const container = {
      id: 'infra/db/1',
      projectId: 'p',
      composeProject: 'infra',
      service: 'db',
      folder: '/p',
      files: [],
      state: 'running' as const,
      health: null,
      exitCode: null,
      ports: []
    }
    mirror.learn(snapshot([], { containers: [] }))
    mirror.receive({ event: 'session.updated', data: session(5, { kind: 'logs' }) })
    mirror.receive({ event: 'containers.updated', data: { containers: [container] } })
    expect(mirror.catchUp(snapshot([], { containers: [structuredClone(container)] }))).toEqual([])
    expect(mirror.catchUp(snapshot([], { containers: [] }))).toEqual([
      { event: 'containers.updated', data: { containers: [] } }
    ])
    // An engine from before them has nothing to tell.
    expect(mirror.catchUp(snapshot([]))).toEqual([])
  })

  it('tells of the environments, and of those that went on without anybody', () => {
    const mirror = new EngineMirror()
    const environments = [{ id: 'e', name: 'Loja', items: [] }]
    const progress = (phase: 'idle' | 'starting', id = 'e') => ({ id, phase, items: [] })
    mirror.learn(snapshot([], { environments: [], environmentProgress: [] }))
    mirror.receive({ event: 'environments.updated', data: { environments } })
    mirror.receive({ event: 'environment.progress', data: progress('starting') })
    const same = { environments: structuredClone(environments), environmentProgress: [progress('starting')] }
    expect(mirror.catchUp(snapshot([], same))).toEqual([])
    const more = [...environments, { id: 'f', name: 'Blog', items: [] }]
    const now = { environments: more, environmentProgress: [progress('idle'), progress('idle', 'f')] }
    expect(mirror.catchUp(snapshot([], now))).toEqual([
      { event: 'environments.updated', data: { environments: more } },
      { event: 'environment.progress', data: progress('idle') },
      { event: 'environment.progress', data: progress('idle', 'f') }
    ])
    expect(mirror.catchUp(snapshot([]))).toEqual([])
  })

  it('tells of the requests of the agents and of the servers that they left', () => {
    const mirror = new EngineMirror()
    const request = { id: 'r', sessionId: 1, agent: null, environment: null, environmentChange: null, items: [], others: [], newProjects: [], revision: 'one' }
    const server = { id: 'd', sessionId: 1, agent: null, projectId: 'p', name: 'x', command: 'x', title: 'x', folder: '/p', ports: [1], stopping: false }
    mirror.learn(snapshot([], { requests: [], detected: [] }))
    mirror.receive({ event: 'requests.updated', data: { requests: [request] } })
    mirror.receive({ event: 'detected.updated', data: { detected: [server] } })
    expect(mirror.catchUp(snapshot([], structuredClone({ requests: [request], detected: [server] })))).toEqual([])
    const detected = [{ ...server, stopping: true }]
    expect(mirror.catchUp(snapshot([], { requests: [], detected }))).toEqual([
      { event: 'requests.updated', data: { requests: [] } },
      { event: 'detected.updated', data: { detected } }
    ])
    expect(mirror.catchUp(snapshot([]))).toEqual([])
  })

  it('calls the person again only for what happened meanwhile', () => {
    const mirror = new EngineMirror()
    mirror.learn(snapshot([session(1, calling('needs')), session(2, calling('needs')), session(3)]))
    const events = mirror.catchUp(
      snapshot([session(1, calling('needs')), session(2, calling('needs', 2)), session(3, calling('done'))])
    )
    expect(events.filter(({ event }) => event === 'session.attention').map(({ data }) => data)).toEqual([
      { id: 2, status: 'needs' },
      { id: 3, status: 'done' }
    ])
  })
})
