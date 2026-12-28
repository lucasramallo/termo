import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Session } from '../shared/protocol'
import { Notifications, type NotificationsOptions } from './notifications'

let supported: boolean
let created: FakeNotification[]

class FakeNotification extends EventEmitter {
  static isSupported = () => supported
  state: 'new' | 'shown' | 'closed' = 'new'
  readonly options: { title: string; body: string }
  constructor(options: { title: string; body: string }) {
    super()
    this.options = options
    created.push(this)
  }
  show(): void {
    this.state = 'shown'
  }
  /** Like the real one, it tells later. */
  close(): void {
    this.state = 'closed'
    queueMicrotask(() => this.emit('close'))
  }
}

const session = (id: number, status: AgentStatus | null, more: Partial<Session> = {}): Session => ({
  id,
  projectId: 'p',
  kind: 'shell',
  title: `sessão ${id}`,
  cwd: '/work',
  status: 'running',
  exitCode: null,
  cols: 80,
  rows: 24,
  createdAt: 1,
  agent: status && { name: 'claude', status, since: 1, detail: 'npm test --secret' },
  unread: status !== null,
  ...more
})

describe('Notifications', () => {
  let where: ReturnType<NotificationsOptions['window']>
  let requests: number
  let notifications: Notifications

  beforeEach(() => {
    supported = true
    created = []
    where = 'inactive'
    requests = 0
    notifications = new Notifications({
      Notification: FakeNotification as unknown as NotificationsOptions['Notification'],
      window: () => where,
      onRequest: () => void requests++
    })
    notifications.learn({ projects: [{ id: 'p', name: 'api', path: '/api', color: '#fff' }], sessions: [] })
  })

  const update = (data: Session) => notifications.receive({ event: 'session.updated', data })
  /** In the order of the engine. */
  const attention = (id: number, status: AgentStatus, more: Partial<Session> = {}) => {
    update(session(id, status, more))
    notifications.receive({ event: 'session.attention', data: { id, status } })
  }
  const states = () => created.map(({ state }) => state)
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it('goes on knowing the projects after a change of areas', () => {
    const projects = [{ id: 'p', name: 'api', path: '/api', color: '#fff', area: 'Pessoal' }]
    notifications.receive({ event: 'projects.updated', data: { projects: [...projects, { ...projects[0]!, id: 'q', name: 'web' }] } })
    attention(1, 'needs')
    attention(2, 'needs', { projectId: 'q' })
    expect(created.map(({ options }) => options.body)).toEqual(['api · sessão 1', 'web · sessão 2'])
  })

  it('says who, what and where, and nothing of the conversation', () => {
    attention(1, 'needs')
    attention(2, 'done', { agent: { name: 'codex', status: 'done', since: 1, detail: null } })
    attention(3, 'failed')
    expect(created.map(({ options }) => options)).toEqual([
      { title: 'Claude Code precisa de você', body: 'api · sessão 1' },
      { title: 'Codex terminou', body: 'api · sessão 2' },
      { title: 'Claude Code falhou', body: 'api · sessão 3' }
    ])
    expect(states()).toEqual(['shown', 'shown', 'shown'])
  })

  it.each(['active', 'none'] as const)('shows nothing if the window is %s', (now) => {
    where = now
    attention(1, 'needs')
    expect(created).toEqual([])
  })

  it('shows nothing where there are no notifications', () => {
    supported = false
    attention(1, 'needs')
    expect(created).toEqual([])
  })

  it('follows new names, and does not go back to the ones of a late snapshot', () => {
    const added = { id: 'q', name: 'web', path: '/web', color: '#fff' }
    notifications.receive({ event: 'project.added', data: added })
    update(session(1, null, { projectId: 'q', title: 'nova' }))
    notifications.learn({ projects: [added], sessions: [session(1, null, { projectId: 'q', title: 'velha' })] })
    notifications.receive({ event: 'session.attention', data: { id: 1, status: 'done' } })
    // Without an agent there is nobody to name.
    expect(created).toEqual([])
    attention(1, 'done', { projectId: 'q', title: 'nova' })
    expect(created[0]!.options.body).toBe('web · nova')
  })

  it('keeps one for each session, the last', async () => {
    attention(1, 'needs')
    attention(2, 'needs')
    attention(1, 'done')
    expect(states()).toEqual(['closed', 'shown', 'shown'])
    // The end of the first one does not make it lose the other.
    await settle()
    update(session(1, 'done', { unread: false }))
    expect(states()).toEqual(['closed', 'shown', 'closed'])
  })

  it('takes away the last one even if the new one is not to be shown', () => {
    attention(1, 'needs')
    where = 'active'
    attention(1, 'done')
    expect(states()).toEqual(['closed'])
  })

  it('stays while unread, and goes when seen, closed or without an engine', () => {
    attention(1, 'done')
    update(session(1, 'working'))
    expect(states()).toEqual(['shown'])
    update(session(1, 'working', { unread: false }))
    attention(2, 'needs')
    notifications.receive({ event: 'session.closed', data: { id: 2 } })
    attention(3, 'needs')
    notifications.forget()
    expect(states()).toEqual(['closed', 'closed', 'closed'])
  })

  it.each(['working', 'idle', null] as const)('takes back the call for the person once it is %s', (status) => {
    attention(1, 'needs')
    // Another request, or another name, of one that still waits.
    update(session(1, 'needs', { title: 'nova' }))
    expect(states()).toEqual(['shown'])
    update(session(1, status, { unread: true }))
    expect(states()).toEqual(['closed'])
  })

  it('asks for the session clicked until a page has it', () => {
    attention(1, 'needs')
    attention(2, 'needs')
    expect(notifications.requestedSession()).toBeUndefined()
    created[1]!.emit('click')
    expect(requests).toBe(1)
    expect(states()).toEqual(['shown', 'closed'])
    expect(notifications.requestedSession()).toBe(2)
    notifications.opened(1)
    expect(notifications.requestedSession()).toBe(2)
    notifications.opened(2)
    expect(notifications.requestedSession()).toBeUndefined()
  })

  it('takes a click on a session that has just been closed, but not of another engine', () => {
    attention(1, 'needs')
    notifications.receive({ event: 'session.closed', data: { id: 1 } })
    created[0]!.emit('click')
    expect(notifications.requestedSession()).toBe(1)
    created[0]!.emit('click')
    notifications.forget()
    expect(notifications.requestedSession()).toBeUndefined()
  })

  it('goes on after one that failed', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      attention(1, 'needs')
      created[0]!.emit('failed', {}, 'not signed')
      expect(log).toHaveBeenCalledWith('Não foi possível notificar:', 'not signed')
      attention(1, 'done')
      expect(states()).toEqual(['shown', 'shown'])
    } finally {
      log.mockRestore()
    }
  })
})
