// The desktop notifications: the engine says when a session calls for the
// person, and this decides whether to show it outside the window.

import type { Notification } from 'electron'
import { attentionText } from '../shared/attention'
import type { AgentStatus, DaemonEvent, EngineSnapshot, Session } from '../shared/protocol'

export interface NotificationsOptions {
  Notification: typeof Notification
  /** `none` without a window; `active` if the person is in it. */
  window(): 'none' | 'active' | 'inactive'
  /** After a click: `requestedSession` has the session to open. */
  onRequest(): void
}

export class Notifications {
  /** What the texts need, from the state and the events that go to the window. */
  private readonly projects = new Map<string, string>()
  private readonly sessions = new Map<number, Session>()
  /** By session. The reference also keeps their events coming. */
  private readonly shown = new Map<number, { notification: Notification; status: AgentStatus }>()
  private requested: number | undefined
  private readonly options: NotificationsOptions

  constructor(options: NotificationsOptions) {
    this.options = options
  }

  /** Takes only what is not known: an event may have been faster than the snapshot. */
  learn({ projects, sessions }: EngineSnapshot): void {
    for (const { id, name } of projects) if (!this.projects.has(id)) this.projects.set(id, name)
    for (const session of sessions) if (!this.sessions.has(session.id)) this.sessions.set(session.id, session)
  }

  receive({ event, data }: DaemonEvent): void {
    switch (event) {
      case 'project.added':
        this.projects.set(data.id, data.name)
        break
      case 'projects.updated':
        for (const { id, name } of data.projects) this.projects.set(id, name)
        break
      case 'project.removed':
        this.projects.delete(data.id)
        break
      case 'session.created':
      case 'session.updated':
        this.sessions.set(data.id, data)
        // Seen; or answered, even if nobody looked at it here.
        if (!data.unread || (this.shown.get(data.id)?.status === 'needs' && data.agent?.status !== 'needs')) {
          this.close(data.id)
        }
        break
      case 'session.closed':
        this.sessions.delete(data.id)
        this.close(data.id)
        break
      case 'session.attention':
        this.notify(data.id, data.status)
        break
    }
  }

  /**
   * The session that the person asked for. It waits for a page that is loading,
   * and goes on waiting if the page that asks is gone before opening it.
   */
  requestedSession(): number | undefined {
    return this.requested
  }

  /** The page has it. */
  opened(id: number): void {
    if (this.requested === id) this.requested = undefined
  }

  /** When the engine is gone: the next one uses the same ids. */
  forget(): void {
    this.closeAll()
    this.projects.clear()
    this.sessions.clear()
    this.requested = undefined
  }

  closeAll(): void {
    for (const id of [...this.shown.keys()]) this.close(id)
  }

  private notify(id: number, status: AgentStatus): void {
    const session = this.sessions.get(id)
    const title = session?.agent && attentionText(session.agent.name, status)
    if (!title) return
    // It tells of something that is over.
    this.close(id)
    const { Notification } = this.options
    if (this.options.window() !== 'inactive' || !Notification.isSupported()) return

    const notification = new Notification({
      title,
      body: [this.projects.get(session.projectId), session.title].filter(Boolean).join(' · ')
    })
    const release = () => {
      // By then there may be a newer one.
      if (this.shown.get(id)?.notification === notification) this.shown.delete(id)
    }
    notification.on('close', release)
    notification.on('failed', (_, error) => {
      release()
      console.error('Não foi possível notificar:', error)
    })
    notification.on('click', () => {
      this.close(id)
      this.requested = id
      this.options.onRequest()
    })
    this.shown.set(id, { notification, status })
    notification.show()
  }

  private close(id: number): void {
    const entry = this.shown.get(id)
    this.shown.delete(id)
    entry?.notification.close()
  }
}
