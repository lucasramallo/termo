import { type ReactNode, useEffect, useId, useRef } from 'react'
import type { AgentLimits, AgentName, CodexLimits, Container, Detected, Service } from '../../../shared/api'
import { kindNames, memoryOfLabel, percentLabel, servicesElsewhereLabel } from '../labels'
import { containerName, containersElsewhere, containersOf, isActive } from '../state/containers'
import { type EnvironmentView, idsIn, itemStatus, type ItemView, shownEnvironments } from '../state/environments'
import { ageLabel, currentWindows, levelOf, renewalLabel, useLimitsClock, windowName } from '../state/limits'
import { type MeasuredUsage, useMachine, useMeasures, useUsage } from '../state/monitor'
import { activeElsewhere, servicesOf, sessionOf } from '../state/services'
import { type State, shownProjects, useStore, useStoreContext } from '../state/store'
import { BusyButton } from './AgentSetup'
import { aboutDetected, AdoptButton, useDetectedControls, whoLeft } from './Detected'
import { EnvironmentHeader, EnvironmentProblems, NewEnvironmentButton, useSought } from './Environments'
import { Icon } from './Icon'
import type { MenuItem } from './Menu'
import { PageBar } from './PageBar'
import { Ribs } from './Ribs'
import {
  aboutService,
  ContainerNote,
  type Controls,
  Cpu,
  ItemNote,
  Memory,
  MISSING,
  MoreButton,
  originOf,
  Ports,
  RestartButton,
  ToggleButton,
  useContainerControls,
  useItemMenu,
  useServiceControls,
  useServiceMenu
} from './Services'
import { type GlyphStatus, StatusGlyph } from './StatusGlyph'

/** What the computer, the limits of the agents and the services are at. */
export function Monitor() {
  const { state } = useStore()
  const { focusRequest, sessions, services, containers, environments, detected, plugins } = state
  const page = useRef<HTMLDivElement>(null)
  useMeasures(true)

  // As in Agora.
  useEffect(() => {
    const active = document.activeElement
    if (active === document.body || active?.closest('[hidden]')) page.current?.focus({ preventScroll: true })
  }, [focusRequest, sessions, services, containers, environments, detected, plugins])

  return (
    <>
      <PageBar title="Monitor" />
      <div ref={page} className="monitor" tabIndex={-1} role="region" aria-label="Monitor">
        <div className="monitor-top">
          <Machine />
          <Limits />
        </div>
        <Services />
      </div>
    </>
  )
}

/** How old what Codex told may be in front of the person. */
const CODEX_REFRESH_MS = 5 * 60_000

/** For what an engine from before this version does not tell. */
const oldEngine = ({ update }: State): string =>
  `O motor em uso é de uma versão anterior do Termo. ${
    update.available
      ? 'Use Reiniciar para atualizar, na lateral.'
      : 'Encerre as sessões, feche o Termo, espere um minuto e abra de novo.'
  }`

function Machine() {
  const { state } = useStore()
  const { machine, failure } = useMachine()
  const id = useId()
  return (
    <section className="machine" aria-labelledby={id}>
      <span
        className="glow"
        style={{ height: `${45 + (machine?.cpu ?? 0) * 0.65}%`, opacity: 0.1 + (machine?.cpu ?? 0) * 0.003 }}
      />
      {/* Stronger as the processor works more. Without a measure, there is hardly any. */}
      <Ribs seed={3} count={64} level={machine ? 0.28 + Math.min(100, machine.cpu) * 0.0035 : 0.12} />
      <div className="machine-text">
        <h2 id={id}>Esta máquina</h2>
        {machine ? (
          <dl>
            <div>
              <dt>CPU</dt>
              <dd>{percentLabel(machine.cpu)}</dd>
            </div>
            <div>
              <dt>Memória</dt>
              <dd>{memoryOfLabel(machine.memoryUsed, machine.memoryTotal)}</dd>
            </div>
          </dl>
        ) : (
          <p>{failure === null ? 'Medindo…' : state.services === null ? oldEngine(state) : failure}</p>
        )}
      </div>
    </section>
  )
}

function Limits() {
  const { state } = useStore()
  const claude = state.limits?.find(({ agent }) => agent === 'claude') ?? null
  const codex = state.codexLimits.limits
  const now = useLimitsClock([claude, codex])
  useFreshCodex(state.codexLimits, now)
  const id = useId()
  return (
    <section className="card limits" aria-labelledby={id}>
      <h2 id={id}>Limites dos agents</h2>
      <AgentWindows agent="claude" limits={claude} now={now}>
        <WhyNoClaude renewed={claude !== null} />
      </AgentWindows>
      <AgentWindows agent="codex" limits={codex} now={now}>
        <WhyNoCodex />
      </AgentWindows>
    </section>
  )
}

/** Asks Codex again as time goes by, since it tells nothing by itself. */
function useFreshCodex(codexLimits: CodexLimits, now: number): void {
  const { api } = useStoreContext()
  useEffect(() => {
    const timer = setInterval(() => api.refreshCodexLimits(), CODEX_REFRESH_MS)
    return () => clearInterval(timer)
    // From the last answer on.
  }, [api, codexLimits])

  const { limits } = codexLimits
  const renewed = (limits?.windows.length ?? 0) - currentWindows(limits, now).length
  const known = useRef({ limits, renewed })
  useEffect(() => {
    const before = known.current
    known.current = { limits, renewed }
    // What comes already renewed was asked for just now.
    if (before.limits === limits && renewed > before.renewed) api.refreshCodexLimits()
  }, [api, limits, renewed])
}

interface AgentWindowsProps {
  agent: AgentName
  limits: AgentLimits | null
  now: number
  /** Why there is no window to show. */
  children: ReactNode
}

function AgentWindows({ agent, limits, now, children }: AgentWindowsProps) {
  const { codexLimits } = useStore().state
  const id = useId()
  const windows = currentWindows(limits, now)
  const age = limits && windows.length > 0 ? ageLabel(limits.readAt, now) : null
  // What is shown is from before it.
  const failed = agent === 'codex' && codexLimits.status === 'failed'
  return (
    <div className="agent-limits" role="group" aria-labelledby={id}>
      <h3>
        <Icon name={agent} size={14} />
        <span id={id}>{kindNames[agent]}</span>
        {age !== null && <span className="limits-age">{age}</span>}
      </h3>
      {windows.length === 0 && children}
      {windows.length > 0 && (
        <ul>
          {windows.map((window) => {
            const { kind, percentUsed, resetsAt } = window
            const name = windowName(window)
            const filled = Math.min(100, percentUsed)
            return (
              <li key={kind}>
                <span className="limit-name">{name}</span>
                <span
                  className="limit-bar"
                  role="meter"
                  aria-label={name}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(filled)}
                  aria-valuetext={`${percentLabel(percentUsed)} usado`}
                  data-level={levelOf(percentUsed)}
                >
                  <span style={{ width: `${filled}%` }} />
                </span>
                <span className="limit-percent" aria-hidden="true">
                  {percentLabel(percentUsed)}
                </span>
                <span className="limit-renewal">{resetsAt !== null && renewalLabel(resetsAt, now)}</span>
              </li>
            )
          })}
        </ul>
      )}
      {windows.length > 0 && failed && <p>A última leitura falhou. Estes valores são da anterior.</p>}
    </div>
  )
}

const NOT_ON_WINDOWS = 'Os limites ainda não funcionam no Windows.'

function WhyNoClaude({ renewed }: { renewed: boolean }) {
  const { state } = useStore()
  const { platform } = useStoreContext().api
  if (platform === 'win32') return <p>{NOT_ON_WINDOWS}</p>
  if (state.limits === null) return <p>{oldEngine(state)}</p>
  if (renewed) return <p>O limite já renovou. O novo valor aparece depois da próxima resposta do Claude Code.</p>
  return (
    <PluginAnswer agent="claude">
      <p>
        Aparece depois da primeira resposta do Claude Code em uma sessão nova. Precisa do Claude Code 2.1.287 ou mais
        novo e de um plano por assinatura: com chave de API não há limites para mostrar.
      </p>
    </PluginAnswer>
  )
}

function WhyNoCodex() {
  const { state } = useStore()
  const { platform } = useStoreContext().api
  if (platform === 'win32') return <p>{NOT_ON_WINDOWS}</p>
  const { status, limits } = state.codexLimits
  switch (status) {
    case 'unread':
      return <p role="status">Lendo os limites do Codex…</p>
    case 'off':
      return (
        <PluginAnswer agent="codex">
          <p>Os limites ainda não foram lidos. O Termo pergunta de novo em alguns minutos.</p>
        </PluginAnswer>
      )
    case 'unavailable':
      return (
        <p>
          O Codex não informou os limites. É o que acontece sem login do ChatGPT, com chave de API ou em uma versão
          antiga do Codex.
        </p>
      )
    case 'failed':
      return (
        <p>
          Não foi possível ler os limites do Codex. O Termo tenta de novo em alguns minutos e quando um Codex termina.
        </p>
      )
    default:
      if (!limits || limits.windows.length === 0) return <p>O plano não informa limites.</p>
      return <p>O limite já renovou. O novo valor aparece em alguns minutos.</p>
  }
}

/** What is wrong with the plugin that brings the limits. With it at work, the answer is another. */
function PluginAnswer({ agent, children }: { agent: AgentName; children: ReactNode }) {
  const { state, actions } = useStore()
  const { states, checking, failure } = state.plugins
  const name = kindNames[agent]
  if (!states) {
    if (failure === null || checking) return <p role="status">Verificando os avisos do {name}…</p>
    return (
      <>
        <p>{failure}</p>
        <BusyButton className="secondary" busy={checking} onClick={actions.checkPlugins}>
          Verificar de novo
        </BusyButton>
      </>
    )
  }
  const plugin = states[agent]
  if (plugin === 'absent') return <p>O {name} não foi encontrado nesta máquina.</p>
  if (plugin !== 'available' && plugin !== 'outdated') return children
  return (
    <>
      <p>
        {plugin === 'outdated' ? 'Atualize' : 'Ative'} os avisos do {name} para ver os limites aqui.
      </p>
      <button className="secondary" aria-haspopup="dialog" onClick={actions.openSettings}>
        Abrir configurações
      </button>
    </>
  )
}

function Services() {
  const { state, actions } = useStore()
  const { sessions, layout } = state
  const id = useId()
  const projects = shownProjects(state)
  const environments = shownEnvironments(state)
  const inside = idsIn(environments)
  const isOut = ({ id }: { id: string }) => !inside.has(id)
  const services = state.services && state.services.filter(isOut)
  const containers = state.containers.filter(isOut)
  // As on the side bar, with the containers of each project after its services.
  const lines = projects.flatMap(({ id }) => [
    ...servicesOf(services, id).map((service) => <ServiceLine key={service.id} service={service} />),
    ...containersOf(containers, id).map((container) => <ContainerLine key={container.id} container={container} />)
  ])
  const others = [activeElsewhere(services, sessions, projects), containersElsewhere(containers, projects)]
  // Under the project that each one is of.
  const left = projects.flatMap(({ id }) => state.detected.filter(({ projectId }) => projectId === id))
  others.push({ running: state.detected.length - left.length, failed: 0 })
  const count = (what: 'running' | 'failed') => others.reduce((sum, counts) => sum + counts[what], 0)
  const elsewhere = { running: count('running'), failed: count('failed') }
  return (
    <section className="card service-table" aria-labelledby={id}>
      <header>
        <h2 id={id}>Serviços</h2>
        <NewEnvironmentButton />
      </header>
      {elsewhere.running + elsewhere.failed > 0 && (
        <p className="elsewhere">
          <StatusGlyph status={elsewhere.failed > 0 ? 'failed' : 'running'} size={14} decorative />
          <span>{servicesElsewhereLabel(elsewhere)}</span>
          <button className="secondary" onClick={() => actions.chooseArea(null)}>
            Ver todas
          </button>
        </p>
      )}
      {state.services === null && <p>{oldEngine(state)}</p>}
      {state.services !== null && lines.length + environments.length + left.length === 0 && (
        <p>
          Nenhum serviço{layout.area == null ? '' : ' nesta área'}. Abra uma sessão do tipo Serviço para acompanhar
          porta, CPU e memória aqui.
        </p>
      )}
      {lines.length + environments.length + left.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col">Nome</th>
              <th scope="col">Projeto</th>
              <th scope="col">Porta</th>
              <th scope="col">CPU</th>
              <th scope="col">Memória</th>
              <th scope="col">
                <span className="visually-hidden">Ação</span>
              </th>
            </tr>
          </thead>
          {environments.map((view) => (
            <EnvironmentLines key={view.environment.id} view={view} />
          ))}
          {lines.length > 0 && (
            <tbody>
              {environments.length > 0 && (
                <tr className="environment-line">
                  <th colSpan={6} scope="rowgroup" className="other-services">
                    Fora de um ambiente
                  </th>
                </tr>
              )}
              {lines}
            </tbody>
          )}
          {left.length > 0 && (
            <tbody>
              <tr className="environment-line">
                <th colSpan={6} scope="rowgroup" className="other-services">
                  Deixados rodando por agents. Ainda não são serviços do Termo, por isso não têm logs aqui.
                </th>
              </tr>
              {left.map((server) => (
                <DetectedLine key={server.id} server={server} />
              ))}
            </tbody>
          )}
        </table>
      )}
    </section>
  )
}

function EnvironmentLines({ view }: { view: EnvironmentView }) {
  const { environment, items } = view
  const place = useRef<HTMLTableSectionElement>(null)
  useSought(environment.id, place)
  return (
    <tbody ref={place} tabIndex={-1} className="environment-lines">
      <tr className="environment-line">
        <th colSpan={6} scope="rowgroup">
          <EnvironmentHeader view={view} />
          <EnvironmentProblems view={view} />
        </th>
      </tr>
      {items.map((item) => {
        if (item.service) return <ServiceLine key={item.key} service={item.service} view={item} />
        if (item.container) return <ContainerLine key={item.key} container={item.container} view={item} />
        return <MissingLine key={item.key} view={item} />
      })}
    </tbody>
  )
}

function ServiceLine({ service, view }: { service: Service; view?: ItemView }) {
  const { state } = useStore()
  const { id, name, projectId } = service
  const session = sessionOf(state.sessions, id)
  const menu = useServiceMenu(id, view)
  const { status, ...controls } = useServiceControls(id, session)
  const usage = useUsage(session?.status === 'running' ? session.id : undefined)
  return (
    <Line
      id={id}
      name={name}
      about={aboutService(service)}
      projectId={projectId}
      status={view ? itemStatus(view, status) : status}
      controls={controls}
      usage={usage}
      ports={usage?.ports}
      menu={menu}
      expected={view && service.port}
      note={view && <ItemNote view={view} status={itemStatus(view, status)} origin={service.command} short />}
    />
  )
}

function ContainerLine({ container, view }: { container: Container; view?: ItemView }) {
  const { actions } = useStore()
  const menu = useItemMenu(view)
  const { status, ...controls } = useContainerControls(container)
  const usage = useUsage(isActive(container) ? container.id : undefined)
  return (
    <Line
      id={container.id}
      name={containerName(container)}
      about={originOf(container)}
      projectId={container.projectId}
      folder={container.folder}
      hasLog={container.projectId !== null || actions.projectBeside(container.id) !== null}
      status={view ? itemStatus(view, status) : status}
      controls={controls}
      usage={usage}
      ports={isActive(container) ? container.ports : []}
      menu={menu}
      note={
        view ? (
          <ItemNote view={view} status={itemStatus(view, status)} origin={originOf(container)} short />
        ) : (
          <>
            <span>Contêiner</span>
            <ContainerNote container={container} status={status} />
          </>
        )
      }
    />
  )
}

function DetectedLine({ server }: { server: Detected }) {
  const { status, ...controls } = useDetectedControls(server)
  const who = whoLeft(server)
  return (
    <Line
      id={server.id}
      name={server.name}
      about={aboutDetected(server)}
      projectId={server.projectId}
      hasLog={false}
      status={status}
      controls={controls}
      usage={useUsage(server.id)}
      ports={server.ports}
      note={
        <>
          {who && <span>{who}</span>}
          {status === 'running' && <AdoptButton server={server} />}
        </>
      }
    />
  )
}

/** Only its environment can start it. */
function MissingLine({ view }: { view: ItemView }) {
  const { key, name, project, target } = view
  const status = itemStatus(view, undefined)
  const menu = useItemMenu(view)
  const folder = target.type === 'container' ? target.folder : ''
  return (
    <Line
      id={key}
      name={name}
      about={MISSING}
      projectId={project?.id ?? null}
      folder={folder}
      hasLog={false}
      status={status}
      usage={undefined}
      ports={undefined}
      menu={menu}
      note={<ItemNote view={view} status={status} origin={folder} short />}
    />
  )
}

interface LineProps {
  id: string
  name: string
  /** What it is, for who points at its name. */
  about: string
  projectId: string | null
  /** Shown in the place of the project, without one. */
  folder?: string
  /** There is a Painel to show it in. */
  hasLog?: boolean
  status: GlyphStatus
  controls?: Controls
  usage: MeasuredUsage | undefined
  ports: number[] | undefined
  /** The port that makes it ready, while it is not open. */
  expected?: number | null
  menu?: MenuItem[]
  /** Under its name. */
  note?: ReactNode
}

function Line(props: LineProps) {
  const { id, name, about, projectId, folder, hasLog = true, status, controls, usage, ports, expected, menu, note } = props
  const { state, actions } = useStore()
  const { toggle, restart } = controls ?? {}
  const project = state.projects.find((project) => project.id === projectId)
  return (
    <tr>
      <th scope="row">
        <span className="service-cell">
          <StatusGlyph status={status} size={14} />
          <span className="service-text">
            {hasLog ? (
              <button className="service-name" title={`Ver os logs de ${name}\n${about}`} onClick={() => actions.showLog(id)}>
                {name}
              </button>
            ) : (
              <span className="service-name" title={about}>
                {name}
              </span>
            )}
            {note && <span className="service-line">{note}</span>}
          </span>
        </span>
      </th>
      <td>
        <span className="service-cell" title={project?.path ?? folder}>
          {project && <span className="swatch" style={{ color: project.color }} />}
          <span className="name">{project?.name ?? folder?.split('/').findLast(Boolean)}</span>
        </span>
      </td>
      <td>
        <span className="service-cell">
          <Ports name={name} ports={ports} short />
          {expected != null && !ports?.includes(expected) && (
            <span title="A porta em que ele fica pronto">{expected}</span>
          )}
        </span>
      </td>
      <td>
        <span className="service-cell">
          <Cpu usage={usage} />
        </span>
      </td>
      <td>
        <Memory usage={usage} />
      </td>
      <td>
        <span className="service-actions">
          {restart && <RestartButton name={name} restart={restart} />}
          {toggle && <ToggleButton name={name} toggle={toggle} />}
          <MoreButton name={name} menu={menu} />
        </span>
      </td>
    </tr>
  )
}
