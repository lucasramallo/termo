import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AgentStatus, Project, Session } from '../../../shared/api'
import { activity, elapsed, exitDescription, folderHint, headline, kindNames, listLabel, requestLabel, shownKind, statusNames, waitingElsewhereLabel } from '../labels'
import { waitingElsewhere } from '../state/areas'
import { agentSessions, waitingCount } from '../state/attention'
import { requestOf } from '../state/requests'
import { hintProps } from '../state/shortcuts'
import { shownProjects, useStore, useStoreContext } from '../state/store'
import { AgentSetup } from './AgentSetup'
import { PageBar } from './PageBar'
import { RequestButton } from './Requests'
import { Ribs } from './Ribs'
import { StatusGlyph } from './StatusGlyph'

const REFRESH_MS = 60_000

/** The agents of every project, or of those in the area chosen. */
export function Now() {
  const { state, actions } = useStore()
  const { nowGroup, focusRequest, plugins } = state
  const projects = shownProjects(state)
  const { area = null } = state.layout
  const page = useRef<HTMLDivElement>(null)
  const now = useClock()
  const own = state.sessions.filter(({ projectId }) => projects.some(({ id }) => id === projectId))
  const sessions = agentSessions(own)
  const elsewhere = waitingElsewhere(state.sessions, state.projects, area, state.requests)

  // The focus would stay in a terminal that is hidden, or be nowhere after the
  // row or the button that had it is gone.
  useEffect(() => {
    const active = document.activeElement
    if (active === document.body || active?.closest('[hidden]')) page.current?.focus({ preventScroll: true })
  }, [focusRequest, state.sessions, plugins])

  return (
    <>
      <PageBar title="Agora" />
      <div ref={page} className="now" tabIndex={-1} role="region" aria-label="Agora">
        <div className="now-page">
          <p className="headline">{headline(sessions, area !== null, waitingCount(own, state.requests))}</p>
          {elsewhere > 0 && (
            <p className="elsewhere">
              <StatusGlyph status="needs" size={15} decorative />
              <span>{waitingElsewhereLabel(elsewhere)}</span>
              <button className="secondary" onClick={() => actions.chooseArea(null)}>
                Ver todas
              </button>
            </p>
          )}
          <OtherRequests agents={sessions} />
          {sessions.length === 0 && <NoAgents />}
          {projects.length > 0 && <Lights sessions={sessions} />}
          {sessions.length > 0 && (
            <>
              <div className="choices now-groups" role="group" aria-label="Agrupar as sessões">
                {(['status', 'project'] as const).map((group) => (
                  <button key={group} aria-pressed={nowGroup === group} onClick={() => actions.groupNow(group)}>
                    {group === 'status' ? 'Por estado' : 'Por projeto'}
                  </button>
                ))}
              </div>
              <SessionList sessions={sessions} now={now} />
            </>
          )}
          {/* At the end, where what it finds out does not move the list. */}
          <AgentSetup />
        </div>
      </div>
    </>
  )
}

/** Of the sessions that are not in the list, since no agent is known in them. */
function OtherRequests({ agents }: { agents: Session[] }) {
  const { state } = useStore()
  const projects = shownProjects(state)
  return state.sessions.map((session) => {
    const request = requestOf(state.requests, session.id)
    if (!request || agents.includes(session) || projects.every(({ id }) => id !== session.projectId)) return null
    return (
      <p key={session.id} className="elsewhere">
        <StatusGlyph status="needs" size={15} decorative />
        <span>{requestLabel(request, session)}</span>
        <RequestButton request={request} session={session} />
      </p>
    )
  })
}

/** The time, once a minute. */
function useClock(): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

function NoAgents() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  return state.projects.length === 0 ? (
    <div className="no-agents">
      <p>Adicione um projeto para abrir o Claude Code ou o Codex nele.</p>
      <button className="primary" onClick={() => void actions.addProject()}>
        Adicionar projeto
      </button>
    </div>
  ) : (
    <div className="no-agents">
      <p>Abra uma sessão do Claude Code ou do Codex para acompanhar por aqui.</p>
      <button
        className="primary"
        {...hintProps('Nova sessão', 'new-session', platform)}
        onClick={actions.openNewSession}
      >
        Nova sessão
      </button>
    </div>
  )
}

function Lights({ sessions }: { sessions: Session[] }) {
  const { state, actions } = useStore()
  const projects = shownProjects(state)
  return (
    <>
      <div className="lights" role="group" aria-label="Projetos">
        {projects.map((project, index) => {
          const own = sessions.filter(({ projectId }) => projectId === project.id)
          const working = own.filter(({ agent }) => agent?.status === 'working').length
          const level = own.length === 0 ? 0.1 : Math.min(1, 0.3 + 0.3 * working)
          const waiting = waitingCount(state.sessions.filter(({ projectId }) => projectId === project.id), state.requests)
          // They are by urgency.
          const status = waiting > 0 ? 'needs' : own[0]?.agent?.status
          const hint = folderHint(project, state.projects)
          const note = activity(own, waiting)
          return (
            <button
              key={project.id}
              className="light"
              style={{ color: project.color }}
              title={project.path}
              aria-label={[project.name, hint, note.toLowerCase()].filter(Boolean).join(', ')}
              onClick={() => actions.selectProject(project.id)}
            >
              <span className="glow" style={{ height: `${45 + level * 65}%`, opacity: 0.12 + level * 0.5 }} />
              <Ribs seed={index} count={24} level={level} />
              <span className="light-name">
                {project.name}
                <span>{note}</span>
              </span>
              {(status === 'needs' || status === 'failed') && (
                <span className="light-sign">
                  <StatusGlyph status={status} size={14} decorative />
                </span>
              )}
            </button>
          )
        })}
      </div>
      <p className="lights-note">A luz fica mais forte nos projetos com agents trabalhando.</p>
    </>
  )
}

const statuses: (AgentStatus | undefined)[] = ['needs', 'failed', 'working', 'done', 'idle', undefined]

/**
 * The titles and the rows are all siblings: a session that goes to another
 * group is the same element in another place, and keeps the focus.
 */
function SessionList({ sessions, now }: { sessions: Session[]; now: number }) {
  const { projects, nowGroup } = useStore().state
  const groups =
    nowGroup === 'status'
      ? statuses.map((status) => ({
          key: status ?? 'none',
          name: status ? statusNames[status] : 'Sem status',
          items: sessions.filter(({ agent }) => agent?.status === status)
        }))
      : projects.map((project) => ({
          key: project.id,
          name: project.name,
          items: sessions.filter(({ projectId }) => projectId === project.id)
        }))
  return (
    <div className="now-list">
      {groups.flatMap(({ key, name, items }) =>
        items.length === 0
          ? []
          : [
              <h2 key={`group ${key}`}>
                {name} <span>{items.length}</span>
              </h2>,
              ...items.map((session, index) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  project={projects.find(({ id }) => id === session.projectId)}
                  now={now}
                  first={index === 0}
                  last={index === items.length - 1}
                />
              ))
            ]
      )}
    </div>
  )
}

interface RowProps {
  session: Session
  project: Project | undefined
  now: number
  /** In its group. */
  first: boolean
  last: boolean
}

function SessionRow({ session, project, now, first, last }: RowProps) {
  const { state, actions } = useStore()
  const { id, title, status, agent } = session
  const open = () => actions.showSession(id)
  const request = requestOf(state.requests, id)
  const asks = agent?.status === 'needs' || request !== undefined
  const detail = agent?.detail ?? (status === 'exited' ? exitDescription(session) : null)

  const name = useRef<HTMLButtonElement>(null)
  const answering = useRef(false)
  // The button to answer is gone with the request.
  useLayoutEffect(() => {
    if (!asks && answering.current) name.current?.focus({ preventScroll: true })
    answering.current = false
  }, [asks])

  return (
    <article className="now-row" aria-label={title} data-first={first || undefined} data-last={last || undefined}>
      <div className="now-line">
        {agent ? <StatusGlyph status={agent.status} size={15} /> : <span className="no-glyph" />}
        <button ref={name} className="now-title" title={detail ?? undefined} onClick={open}>
          {title}
        </button>
        {project && (
          <span className="now-project">
            <span className="swatch" style={{ color: project.color }} />
            <span className="name">{project.name}</span>
          </span>
        )}
        <span className="now-detail">{!asks && detail}</span>
        {agent && <time dateTime={new Date(agent.since).toISOString()}>{elapsed(agent.since, now)}</time>}
      </div>
      {request && (
        <div className="ask">
          <p>{requestLabel(request, session)}</p>
          <code className="verbatim">{listLabel(request.items.map(({ name }) => name))}</code>
          <RequestButton request={request} session={session} primary />
        </div>
      )}
      {asks && !request && (
        <div className="ask">
          <p>{kindNames[shownKind(session)]} espera sua resposta</p>
          {detail && <code>{detail}</code>}
          <button
            className="primary"
            aria-label={`Abrir para responder: ${title}`}
            onFocus={() => (answering.current = true)}
            onBlur={() => (answering.current = false)}
            onClick={open}
          >
            Abrir para responder
          </button>
        </div>
      )}
    </article>
  )
}
