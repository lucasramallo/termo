import { useEffect, useRef } from 'react'
import type { Container, Service, Session } from '../../../shared/api'
import { containerName, containersOf } from '../state/containers'
import { environmentsOf, idsIn } from '../state/environments'
import { useMeasures } from '../state/monitor'
import { servicesOf, sessionOf } from '../state/services'
import { currentProject, loggedContainer, loggedService, useStore, useStoreContext } from '../state/store'
import { TerminalView } from '../terminal/TerminalView'
import { DetectedGroup } from './Detected'
import { EnvironmentGroup, NewEnvironmentButton } from './Environments'
import { Icon } from './Icon'
import { ContainerRow, ServiceRow } from './Services'

/** The environments, the services and the containers of the current project, and the log of one of them. */
export function Panel() {
  const { state, actions } = useStore()
  const { focusRequest, sessions } = state
  const page = useRef<HTMLDivElement>(null)
  // Agora may be over it.
  const onScreen = state.view === 'project'
  useMeasures(onScreen)
  const project = currentProject(state)
  const environments = environmentsOf(state, project?.id ?? null)
  // What is in an environment is there, with all that can be done to it.
  const inside = idsIn(environments)
  const isOut = ({ id }: { id: string }) => !inside.has(id)
  const services = servicesOf(state.services, project?.id ?? null).filter(isOut)
  const logged = loggedService(state)
  const containers = containersOf(state.containers, project?.id ?? null).filter(isOut)
  const loggedOne = loggedContainer(state)
  const left = state.detected.filter(({ projectId }) => projectId === project?.id)

  // The focus would stay in a terminal that is hidden, or be nowhere after what
  // had it is gone.
  useEffect(() => {
    if (!onScreen) return
    const active = document.activeElement
    if (active === document.body || active?.closest('[hidden]')) page.current?.focus({ preventScroll: true })
  }, [onScreen, focusRequest, sessions, state.services, state.containers, state.environments, state.detected])

  if (!project) return null
  return (
    <div ref={page} className="panel" tabIndex={-1} role="region" aria-label="Painel">
      <div className="panel-columns">
        <section className="card services">
          <header>
            <h2>Serviços</h2>
            <NewEnvironmentButton />
            <button className="quiet" onClick={() => actions.openNewService(project.id)}>
              <Icon name="plus" size={14} />
              Adicionar serviço
            </button>
          </header>
          {environments.length + services.length + containers.length + left.length === 0 && (
            <p>
              Nenhum serviço neste projeto. Abra uma sessão do tipo Serviço para acompanhar porta, CPU e logs aqui.
            </p>
          )}
          {environments.map((view) => (
            <EnvironmentGroup key={view.environment.id} view={view} logged={logged?.id ?? loggedOne?.id} />
          ))}
          {environments.length > 0 && services.length + containers.length > 0 && (
            <h3 className="other-services">Fora de um ambiente</h3>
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
          {containers.map((container) => (
            <ContainerRow
              key={container.id}
              container={container}
              current={container === loggedOne}
              title="Ver os logs"
              onOpen={() => actions.showLog(container.id)}
            />
          ))}
          <DetectedGroup servers={left} />
        </section>
        {logged && <ServiceLog service={logged} session={sessionOf(sessions, logged.id)} />}
        {loggedOne && <LogOfContainer container={loggedOne} />}
      </div>
    </div>
  )
}

function ServiceLog({ service, session }: { service: Service; session: Session | undefined }) {
  const { actions } = useStoreContext()
  return (
    <section className="card log">
      <header>
        <h2 title={service.name}>Logs de {service.name}</h2>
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
  )
}

function LogOfContainer({ container }: { container: Container }) {
  const { state, actions } = useStore()
  // Of the one chosen before, until the store follows this one.
  const log = state.containerLog?.id === container.id ? state.containerLog : null
  const session = log?.session ?? null
  const name = containerName(container)
  return (
    <section className="card log">
      <header>
        <h2 title={name}>Logs de {name}</h2>
      </header>
      {session && (
        <div className="terminal-slot">
          <TerminalView session={session} focused={false} log />
        </div>
      )}
      {log && !session && log.failure === null && (
        <p className="log-wait" role="status">
          Abrindo os logs…
        </p>
      )}
      {log && log.failure !== null && (
        <div className="log-note" role="alert">
          <p>Não foi possível abrir os logs. {log.failure}</p>
          <button className="secondary" onClick={actions.retryLog}>
            Tentar de novo
          </button>
        </div>
      )}
      {session?.status === 'exited' && log?.failure === null && (
        <p className="log-note" role="status">
          O contêiner parou, e os logs terminam aqui. Eles voltam sozinhos quando ele iniciar.
        </p>
      )}
    </section>
  )
}
