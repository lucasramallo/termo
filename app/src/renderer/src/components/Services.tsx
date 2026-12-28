// What the Painel, the Monitor and the panes show of a service, and of a
// container, which is as one of them but for what only the person creates.

import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import type { Container, Service, Session } from '../../../shared/api'
import { containerStatusNames, memoryLabel, percentLabel } from '../labels'
import { containerName, type ContainerStatus, isActive, shownStatus } from '../state/containers'
import { HISTORY, type MeasuredUsage, useUsage } from '../state/monitor'
import { type ServiceStatus, serviceStatus } from '../state/services'
import { useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { MenuButton } from './MenuButton'
import type { MenuItem } from './Menu'
import { StatusGlyph } from './StatusGlyph'

/** Beyond these, how many more there are. */
const MAX_PORTS = 4

interface Control {
  label: string
  icon: 'start' | 'stop' | 'restart'
  disabled: boolean
  /** For a menu, which closes with the click. */
  run: () => void
  /** For a button, which stays there. */
  button: { onClick: (event: MouseEvent) => void; onKeyDown: (event: KeyboardEvent) => void; 'aria-disabled'?: boolean }
}

export interface Controls {
  toggle: Control
  /** For what is stopped it would be the same as to start it. */
  restart: Control | null
}

/** Makes what does something to a service or to a container, once for a double click. */
function useControl(id: string) {
  const { actions } = useStoreContext()
  return (label: string, icon: Control['icon'], disabled: boolean, act: () => void): Control => {
    const run = (clicks = 1) => {
      if (actions.pressService(id, clicks) && !disabled) act()
    }
    const button = {
      onClick: (event: MouseEvent) => run(event.detail),
      onKeyDown: ignoreHeld,
      'aria-disabled': disabled || undefined
    }
    return { label, icon, disabled, run: () => run(), button }
  }
}

/** What can be done now with a service, given its session. */
export function useServiceControls(id: string, session: Session | undefined): Controls & { status: ServiceStatus } {
  const { state, actions } = useStore()
  const control = useControl(id)
  const status = serviceStatus(session)
  // One on its way can be stopped too, also while the one before it ends.
  const active = status === 'running' || state.starting.includes(id)
  const stopping = status === 'stopping' && !active
  return {
    status,
    toggle:
      active || stopping
        ? control('Parar', 'stop', stopping, () => void actions.stopService(id))
        : control('Iniciar', 'start', false, () => void actions.startService(id)),
    restart: active ? control('Reiniciar', 'restart', false, () => void actions.restartService(id)) : null
  }
}

/** The same with a container. Nothing else can be done until what was asked for is. */
export function useContainerControls(container: Container): Controls & { status: ContainerStatus } {
  const { state, actions } = useStore()
  const { id } = container
  const control = useControl(id)
  const doing = state.acting[id]?.verb
  const busy = doing !== undefined
  // As it was when it was asked for, or the button would do the opposite meanwhile.
  const active = busy ? doing !== 'start' : isActive(container)
  return {
    status: shownStatus(container, doing),
    toggle: active
      ? control('Parar', 'stop', busy, () => void actions.stopContainer(id))
      : control('Iniciar', 'start', busy, () => void actions.startContainer(id)),
    restart:
      active && doing !== 'stop'
        ? control('Reiniciar', 'restart', busy, () => void actions.restartContainer(id))
        : null
  }
}

/** A key held down clicks over and over, also on what the button turns into. */
function ignoreHeld(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

interface RowProps {
  /** Its log is the one on screen. */
  current: boolean
  /** A click on its name. */
  title: string
  onOpen: () => void
}

export function ServiceRow({ service, session, ...row }: RowProps & { service: Service; session: Session | undefined }) {
  const { actions } = useStoreContext()
  const { id, name, command } = service
  const { status, ...controls } = useServiceControls(id, session)
  const usage = useUsage(status === 'running' || status === 'stopping' ? session?.id : undefined)
  return (
    <Row
      {...row}
      name={name}
      status={status}
      controls={controls}
      usage={usage}
      ports={usage?.ports}
      menu={[
        { label: 'Editar', run: () => actions.openService(id) },
        { label: 'Excluir', run: () => actions.requestRemoveService(id) }
      ]}
    >
      {status === 'failed' && <Failure exitCode={session?.exitCode ?? null} />}
      <span className="service-command" title={command}>
        {command}
      </span>
    </Row>
  )
}

export function ContainerRow({ container, ...row }: RowProps & { container: Container }) {
  const name = containerName(container)
  const { status, ...controls } = useContainerControls(container)
  const usage = useUsage(isActive(container) ? container.id : undefined)
  return (
    <Row
      {...row}
      name={name}
      status={status}
      controls={controls}
      usage={usage}
      ports={isActive(container) ? container.ports : []}
    >
      <ContainerNote container={container} status={status} />
      <span className="service-command" title={originOf(container)}>
        Contêiner · {container.composeProject}
      </span>
    </Row>
  )
}

/** Where a container comes from, in full. */
export const originOf = ({ composeProject, folder, files }: Container): string =>
  [`Contêiner do projeto ${composeProject}, do Docker Compose`, ...(files.length > 0 ? files : [folder])].join('\n')

/** Its state in words, unless the sign beside its name is enough. */
export function ContainerNote({ container, status }: { container: Container; status: ContainerStatus }) {
  if (status === 'running' || status === 'stopped') return null
  if (status === 'failed') return <Failure exitCode={container.exitCode} />
  return (
    <span className="service-state" data-status={status}>
      {containerStatusNames[status]}
    </span>
  )
}

function Failure({ exitCode }: { exitCode: number | null }) {
  return <span className="service-failure">{exitCode === null ? 'Falhou' : `Falhou, código ${exitCode}`}</span>
}

interface RowContentProps extends RowProps {
  name: string
  status: ServiceStatus | ContainerStatus
  controls: Controls
  usage: MeasuredUsage | undefined
  ports: number[] | undefined
  menu?: MenuItem[]
  /** What goes under its name, before the ports. */
  children: ReactNode
}

function Row({ name, status, controls, usage, ports, menu, current, title, onOpen, children }: RowContentProps) {
  const { toggle, restart } = controls
  return (
    <article className="service-row" aria-label={name}>
      <StatusGlyph status={status} size={14} />
      <div className="service-text">
        <button className="service-name" title={title} aria-current={current || undefined} onClick={onOpen}>
          {name}
        </button>
        <div className="service-line">
          {children}
          <Ports name={name} ports={ports} />
        </div>
      </div>
      <div className="service-numbers" data-measured={usage !== undefined || undefined}>
        <Cpu usage={usage} />
        <Memory usage={usage} />
      </div>
      {restart ? <RestartButton name={name} restart={restart} /> : <span className="no-action" />}
      <ToggleButton name={name} toggle={toggle} />
      {menu ? (
        <MenuButton label={`Mais ações de ${name}`} title="Mais ações" icon="more" items={menu} />
      ) : (
        <span className="no-action" />
      )}
    </article>
  )
}

export function RestartButton({ name, restart }: { name: string; restart: Control }) {
  return (
    <button className="icon-button" aria-label={`${restart.label} ${name}`} title={restart.label} {...restart.button}>
      <Icon name={restart.icon} size={14} />
    </button>
  )
}

export function ToggleButton({ name, toggle }: { name: string; toggle: Control }) {
  return (
    <button className="service-toggle" aria-label={`${toggle.label} ${name}`} {...toggle.button}>
      {toggle.label}
    </button>
  )
}

interface PortsProps {
  /** Of the service. */
  name: string
  ports: number[] | undefined
  /** Only the numbers, for a column that says what they are. */
  short?: boolean
}

/** Each one opens in the browser. */
export function Ports({ name, ports = [], short = false }: PortsProps) {
  const { api } = useStoreContext()
  const more = ports.slice(MAX_PORTS)
  return (
    <>
      {ports.slice(0, MAX_PORTS).map((port) => {
        const url = `http://localhost:${port}`
        return (
          <button
            key={port}
            className="service-port"
            aria-label={`Abrir a porta ${port} de ${name} no navegador`}
            title={`Abrir ${url}`}
            onClick={() => api.openLink(url)}
          >
            {short ? port : `porta ${port}`}
          </button>
        )
      })}
      {more.length > 0 && (
        <span className="service-more" title={`Portas ${more.join(', ')}`}>
          mais {more.length}
        </span>
      )}
    </>
  )
}

interface MeasureProps {
  usage: MeasuredUsage | undefined
}

/** Its place stays empty while nothing is known: nothing is not zero. */
export function Cpu({ usage }: MeasureProps) {
  return (
    <>
      <CpuBars history={usage?.history ?? []} />
      <span className="service-cpu">
        {usage && (
          <>
            <span className="visually-hidden">CPU </span>
            {percentLabel(usage.cpu)}
          </>
        )}
      </span>
    </>
  )
}

export function Memory({ usage }: MeasureProps) {
  return (
    <span className="service-memory">
      {usage && (
        <>
          <span className="visually-hidden">Memória </span>
          {memoryLabel(usage.memory)}
        </>
      )}
    </span>
  )
}

/** Under this, in percentage of the CPU, the bars never fill the height. */
const LOW_CPU = 25

/** One bar for each sample, with the newest on the right. The number beside them says the same. */
export function CpuBars({ history }: { history: number[] }) {
  const top = Math.max(LOW_CPU, ...history)
  return (
    <span className="cpu-bars" aria-hidden="true">
      {history.map((cpu, index) => {
        const place = HISTORY - history.length + index
        const height = Math.max(9, Math.round((cpu / top) * 100))
        return <span key={place} style={{ height: `${height}%`, opacity: 0.35 + (0.65 * place) / (HISTORY - 1) }} />
      })}
    </span>
  )
}
