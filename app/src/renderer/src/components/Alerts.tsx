import { useEffect, useState } from 'react'
import { attentionText } from '../../../shared/attention'
import { requestOf } from '../state/requests'
import { type Alert, shownProjects, useStore } from '../state/store'
import { Icon } from './Icon'
import { StatusGlyph } from './StatusGlyph'

const ALERT_MS = 8000
/** The side bar shows the others. */
const MOST = 3

/**
 * What the agents of the other sessions did, over the panes or under Agora. Always on the page:
 * screen readers only announce changes to what was there.
 */
export function Alerts() {
  const { state } = useStore()
  // Agora already has what is in the area on screen.
  const inAgora = new Set(state.view === 'now' ? shownProjects(state).map(({ id }) => id) : [])
  const projectOf = ({ id }: Alert) => state.sessions.find((session) => session.id === id)?.projectId ?? ''
  const shown = state.alerts.filter((alert) => !inAgora.has(projectOf(alert))).slice(-MOST).reverse()
  return (
    <ul className="alerts" aria-label="Notificações" aria-live="polite">
      {shown.map((alert) => (
        <AlertCard key={alert.key} alert={alert} />
      ))}
    </ul>
  )
}

function AlertCard({ alert }: { alert: Alert }) {
  const { state, actions } = useStore()
  const { key, id, status } = alert
  const session = state.sessions.find((session) => session.id === id)
  const project = state.projects.find((project) => project.id === session?.projectId)
  const [held, setHeld] = useState(false)

  // A request stays until it is answered. The time of the others only counts
  // with the person here, and not while they are at it.
  const leaves = status !== 'needs' && state.windowActive && !held
  useEffect(() => {
    if (!leaves) return
    const timer = setTimeout(() => actions.dismissAlert(key), ALERT_MS)
    return () => clearTimeout(timer)
  }, [leaves, actions, key])

  if (!session?.agent) return null
  // What it waits for is not in its terminal.
  const request = status === 'needs' ? requestOf(state.requests, id) : undefined
  const text = attentionText(session.agent.name, status)
  return (
    <li
      className="alert"
      data-status={status}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <button
        className="alert-open"
        title={request ? 'Ver o pedido' : 'Abrir a sessão'}
        onClick={() => (request ? actions.openRequest(request.id) : actions.showSession(id))}
      >
        <StatusGlyph status={status} size={16} decorative />
        <span className="alert-text">
          <strong>{text}</strong>
          <span>{[project?.name, session.title].filter(Boolean).join(' · ')}</span>
          {status === 'needs' && session.agent.detail && <code>{session.agent.detail}</code>}
        </span>
      </button>
      <button
        className="icon-button"
        aria-label={`Dispensar: ${text}`}
        title="Dispensar"
        onClick={() => actions.dismissAlert(key)}
      >
        <Icon name="close" size={12} />
      </button>
    </li>
  )
}
