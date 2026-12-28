import { type ReactNode, useEffectEvent, useLayoutEffect, useRef } from 'react'
import type { Session } from '../../../shared/api'
import { exitDescription, kindNames, serviceStatusNames, sessionNotes, shownKind, statusNames } from '../labels'
import { serviceStatus } from '../state/services'
import { hintProps, keysOf } from '../state/shortcuts'
import { useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { RequestStrip } from './Requests'
import { useServiceControls } from './Services'
import { RenameField, useRename } from './SessionTitle'
import { StatusGlyph } from './StatusGlyph'

interface Props {
  session: Session
  /** From 1, among `count` panes. */
  position: number
  count: number
  /** Its `grid-area`. */
  area: string
  focused: boolean
  hidden: boolean
  /** The pane it changes places with, without dragging. */
  next: Session
  onDragStart: () => void
  onDragEnd: () => void
  /** If what is over it can be dropped. */
  accepts: () => boolean
  onDrop: () => void
  children: ReactNode
}

export function PaneFrame(props: Props) {
  const { session, position, count, area, focused, hidden, next, accepts, children } = props
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const { id, title, status, agent } = session
  const kind = shownKind(session)
  const rename = useRename(session)
  const alone = count === 1
  const kindName = kindNames[kind]
  const service = kind === 'service' ? serviceStatus(session) : undefined
  const meta = [
    title.toLowerCase() === kindName.toLowerCase() ? '' : kindName,
    // How a service ended is in its state, but for the code.
    service ? sessionNotes(session).slice(1).join() : status === 'exited' ? exitDescription(session) : ''
  ]
  const maximizeLabel = state.maximized ? 'Voltar à grade' : 'Focar em uma'

  const { renameRequest } = state
  const seenRequest = useRef(renameRequest)
  const answerRename = useEffectEvent(() => {
    if (focused) rename.start()
  })
  // Before anything else is typed, which would go to the terminal.
  useLayoutEffect(() => {
    if (renameRequest !== seenRequest.current) answerRename()
    seenRequest.current = renameRequest
  }, [renameRequest])

  return (
    <section
      className="pane"
      aria-label={alone ? title : `${title}, painel ${position} de ${count}`}
      data-focused={(focused && !alone) || undefined}
      hidden={hidden}
      style={{ gridArea: area }}
      onMouseDown={() => actions.focusPane(id)}
      onFocus={() => actions.focusPane(id)}
      onDragOver={(event) => {
        if (accepts()) event.preventDefault()
      }}
      onDrop={(event) => {
        event.preventDefault()
        props.onDrop()
        actions.focusTerminal()
      }}
    >
      <div
        className="pane-bar"
        draggable={!alone && !state.maximized && !rename.editing}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('application/x-termo-pane', String(id))
          props.onDragStart()
        }}
        onDragEnd={props.onDragEnd}
        onClick={(event) => {
          if (!(event.target as Element).closest('button, input')) actions.focusTerminal()
        }}
        onDoubleClick={() => {
          if (!alone) actions.toggleMaximized(id)
        }}
        onKeyDown={rename.onKeyDown}
      >
        <Icon name={kind} size={14} />
        {rename.editing ? (
          <RenameField
            title={title}
            onFinish={(value) => {
              // Not if it finished because the focus went elsewhere.
              const kept = document.activeElement instanceof HTMLInputElement
              rename.finish(value)
              if (kept) actions.focusTerminal()
            }}
          />
        ) : (
          <span
            className="pane-title"
            title={`Clique duas vezes${focused ? ` ou ${keysOf('rename-session', platform)}` : ''} para ${service ? 'editar' : 'renomear'}`}
            onDoubleClick={(event) => {
              event.stopPropagation()
              rename.start()
            }}
          >
            {title}
          </span>
        )}
        {agent && (
          <span className="pane-status">
            <StatusGlyph status={agent.status} size={14} decorative />
            <span className="pane-status-name">{statusNames[agent.status]}</span>
          </span>
        )}
        {service && (
          <span className="pane-status">
            <StatusGlyph status={service} size={14} decorative />
            <span className="pane-status-name">{serviceStatusNames[service]}</span>
          </span>
        )}
        <span className="pane-meta">{meta.filter(Boolean).join(' · ')}</span>
        <div className="pane-actions" onDoubleClick={(event) => event.stopPropagation()}>
          {session.serviceId != null && <ServiceButtons id={session.serviceId} session={session} />}
          {!alone && !state.maximized && (
            <button
              className="icon-button"
              aria-label={`Trocar de lugar com ${next.title}`}
              title={`Trocar de lugar com ${next.title}`}
              onClick={() => actions.swapPanes(id, next.id)}
            >
              <Icon name="swap" size={13} />
            </button>
          )}
          {!alone && (
            <button
              className="icon-button"
              aria-label={`${maximizeLabel}: ${title}`}
              {...hintProps(maximizeLabel, focused ? 'toggle-maximized' : undefined, platform)}
              onClick={() => actions.toggleMaximized(id)}
            >
              <Icon name={state.maximized ? 'collapse' : 'expand'} size={13} />
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Tirar da tela"
            {...hintProps('Tirar da tela, sem encerrar a sessão', focused ? 'hide-pane' : undefined, platform)}
            onClick={() => actions.hidePane(id)}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      </div>
      <RequestStrip session={session} />
      <div className="terminal-slot">{children}</div>
    </section>
  )
}

function ServiceButtons({ id, session }: { id: string; session: Session }) {
  const { toggle, restart } = useServiceControls(id, session)
  return (
    <>
      <button
        className="icon-button"
        aria-label={`${toggle.label} ${session.title}`}
        title={toggle.label}
        {...toggle.button}
      >
        <Icon name={toggle.icon} size={13} />
      </button>
      {restart && (
        <button
          className="icon-button"
          aria-label={`${restart.label} ${session.title}`}
          title={restart.label}
          {...restart.button}
        >
          <Icon name={restart.icon} size={13} />
        </button>
      )}
    </>
  )
}
