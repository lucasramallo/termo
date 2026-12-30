import { useEffect, useRef, useState } from 'react'
import type { Conversation } from '../../../shared/api'
import { elapsed, folderHint } from '../labels'
import { filterConversations, groupByAge, sessionWith } from '../state/history'
import { shownProjects, useStore } from '../state/store'
import { Icon } from './Icon'
import { PageBar } from './PageBar'

/** The conversations of Claude Code in every project, or in those of the area chosen. */
export function History() {
  const { state } = useStore()
  const { conversations } = state
  const projects = shownProjects(state)
  const [query, setQuery] = useState('')
  const [now] = useState(Date.now)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => field.current?.focus({ preventScroll: true }), [])

  const nameOf = (id: string) => projects.find((project) => project.id === id)?.name ?? ''
  const own = (conversations ?? []).filter(({ projectId }) => projects.some(({ id }) => id === projectId))
  const found = filterConversations(own, query, nameOf)
  return (
    <>
      <PageBar title="Histórico" />
      <div className="now" role="region" aria-label="Histórico">
        <div className="now-page">
          <label className="history-field">
            <Icon name="search" size={16} />
            <input
              ref={field}
              type="text"
              aria-label="Filtrar conversas"
              placeholder="Conversa ou projeto"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <p className="history-note" role="status">
            {conversations === null
              ? 'Lendo as conversas…'
              : own.length === 0
                ? 'As conversas do Claude Code nos seus projetos aparecem aqui.'
                : found.length === 0 && 'Nenhuma conversa com esse texto.'}
          </p>
          <div className="now-list">
            {groupByAge(found, now).map(({ name, items }) => (
              <section key={name} className="history-group" aria-label={name}>
                <h2>
                  {name} <span>{items.length}</span>
                </h2>
                {items.map((conversation, index) => (
                  <ConversationRow
                    key={`${conversation.projectId} ${conversation.id}`}
                    conversation={conversation}
                    now={now}
                    first={index === 0}
                    last={index === items.length - 1}
                  />
                ))}
              </section>
            ))}
          </div>
        </div>
      </div>
    </>
  )
}

interface RowProps {
  conversation: Conversation
  now: number
  /** In its group. */
  first: boolean
  last: boolean
}

function ConversationRow({ conversation, now, first, last }: RowProps) {
  const { state, actions } = useStore()
  const { id, projectId, title, at } = conversation
  const project = state.projects.find((project) => project.id === projectId)
  const hint = project && folderHint(project, state.projects)
  return (
    <article className="now-row" aria-label={title} data-first={first || undefined} data-last={last || undefined}>
      <div className="now-line">
        <Icon name="claude" size={15} />
        <button className="now-title" title={title} onClick={() => void actions.resumeConversation(conversation)}>
          {title}
        </button>
        {project && (
          <span className="now-project">
            <span className="swatch" style={{ color: project.color }} />
            <span className="name">{hint === undefined ? project.name : `${project.name} (${hint})`}</span>
          </span>
        )}
        <span className="now-detail">{sessionWith(state.sessions, id) && 'Aberta'}</span>
        <time dateTime={new Date(at).toISOString()}>{elapsed(at, now)}</time>
      </div>
    </article>
  )
}
