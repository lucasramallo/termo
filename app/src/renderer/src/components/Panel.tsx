import { useEffect, useRef } from 'react'
import { useMeasures } from '../state/monitor'
import { servicesOf, sessionOf } from '../state/services'
import { currentProject, loggedService, useStore } from '../state/store'
import { TerminalView } from '../terminal/TerminalView'
import { Icon } from './Icon'
import { ServiceRow } from './Services'

/** The services of the current project, and the log of one of them. */
export function Panel() {
  const { state, actions } = useStore()
  const { focusRequest, sessions } = state
  const page = useRef<HTMLDivElement>(null)
  // Agora may be over it.
  const onScreen = state.view === 'project'
  useMeasures(onScreen)
  const project = currentProject(state)
  const services = servicesOf(state.services, project?.id ?? null)
  const logged = loggedService(state)
  const session = logged && sessionOf(sessions, logged.id)

  // The focus would stay in a terminal that is hidden, or be nowhere after what
  // had it is gone.
  useEffect(() => {
    if (!onScreen) return
    const active = document.activeElement
    if (active === document.body || active?.closest('[hidden]')) page.current?.focus({ preventScroll: true })
  }, [onScreen, focusRequest, sessions, state.services])

  if (!project) return null
  return (
    <div ref={page} className="panel" tabIndex={-1} role="region" aria-label="Painel">
      <div className="panel-columns">
        <section className="card services">
          <header>
            <h2>Serviços</h2>
            <button className="quiet" onClick={() => actions.openNewService(project.id)}>
              <Icon name="plus" size={14} />
              Adicionar serviço
            </button>
          </header>
          {services.length === 0 && (
            <p>
              Nenhum serviço neste projeto. Abra uma sessão do tipo Serviço para acompanhar porta, CPU e logs aqui.
            </p>
          )}
          {services.map((service) => (
            <ServiceRow
              key={service.id}
              service={service}
              session={sessionOf(sessions, service.id)}
              current={service === logged}
              title="Ver os logs"
              onOpen={() => actions.showLog(service.id)}
            />
          ))}
        </section>
        {logged && (
          <section className="card log">
            <header>
              <h2 title={logged.name}>Logs de {logged.name}</h2>
              {session && (
                <button
                  className="quiet"
                  title="Para digitar no terminal do serviço"
                  onClick={() => actions.showSession(session.id)}
                >
                  Abrir em Terminais
                </button>
              )}
            </header>
            {session ? (
              <div className="terminal-slot">
                <TerminalView session={session} focused={false} log />
              </div>
            ) : (
              <p>Sem logs ainda. Eles aparecem aqui quando o serviço iniciar.</p>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
