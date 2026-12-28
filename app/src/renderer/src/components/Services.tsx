// What the Painel, the Monitor and the panes show of a service, and of a
// container, which is as one of them but for what only the person creates.

import { type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import type { Container, Service, Session } from '../../../shared/api'
import { itemStatusNames, memoryLabel, percentLabel } from '../labels'
import { containerName, type ContainerStatus, isActive, shownStatus } from '../state/containers'
import { type ItemStatus, itemStatus, type ItemView } from '../state/environments'
import { HISTORY, type MeasuredUsage, useUsage } from '../state/monitor'
import { type ServiceStatus, serviceStatus } from '../state/services'
import { isBusy, useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { MenuButton } from './MenuButton'
import type { MenuItem } from './Menu'
import { StatusGlyph } from './StatusGlyph'
import { Verbatim } from './Verbatim'

/** Beyond these, how many more there are. */
const MAX_PORTS = 4

export interface Control {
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

/** Makes what does something to a service, to a container or to an environment, once for a double click. */
export function useControl(id: string) {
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

/** What can be done to a service besides running it. */
export function useServiceMenu(id: string, view?: ItemView): MenuItem[] {
  const { actions } = useStore()
  return [
    { label: 'Editar', run: () => actions.openService(id) },
    ...useItemMenu(view),
    { label: 'Excluir', run: () => actions.requestRemoveService(id) }
  ]
}

/** What can be done to a part of an environment, unless it starts or stops. */
export function useItemMenu(view: ItemView | undefined): MenuItem[] {
  const { state, actions } = useStore()
  if (!view || isBusy(state, view.environment)) return []
  return [{ label: 'Remover do ambiente', run: () => actions.requestRemoveItem(view.environment, view.key) }]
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
  /** As a part of an environment. */
  view?: ItemView
}

export function ServiceRow({ service, session, view, ...row }: RowProps & { service: Service; session: Session | undefined }) {
  const { id, name, command } = service
  const menu = useServiceMenu(id, view)
  const { status, ...controls } = useServiceControls(id, session)
  const usage = useUsage(status === 'running' || status === 'stopping' ? session?.id : undefined)
  return (
    <Row
      {...row}
      name={name}
      status={view ? itemStatus(view, status) : status}
      controls={controls}
      usage={usage}
      ports={usage?.ports}
      menu={menu}
    >
      {view ? (
        <ItemNote view={view} status={itemStatus(view, status)} origin={command} open={usage?.ports} />
      ) : (
        <>
          {status === 'failed' && <Failure exitCode={session?.exitCode ?? null} />}
          <ClippedCommand text={command} title={aboutService(service)} />
        </>
      )}
    </Row>
  )
}

/** In one line. If that is not all of it, a press shows the rest. */
export function ClippedCommand({ text, title }: { text: string; title: string }) {
  const place = useRef<HTMLElement>(null)
  const [isCut, setCut] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    // Open, it takes all the lines that it needs, and is still one that is cut otherwise.
    if (open) return
    const look = () => setCut(place.current!.scrollWidth > place.current!.clientWidth)
    look()
    const observer = new ResizeObserver(look)
    observer.observe(place.current!)
    return () => observer.disconnect()
  }, [text, open, isCut])
  if (!isCut) {
    return (
      <span ref={place} className="service-command" title={title}>
        <Verbatim text={text} />
      </span>
    )
  }
  return (
    <button
      ref={place as RefObject<HTMLButtonElement>}
      className="service-command"
      aria-expanded={open}
      title={open ? 'Mostrar em uma linha' : 'Mostrar o comando inteiro'}
      onClick={() => setOpen(!open)}
    >
      <Verbatim text={text} />
    </button>
  )
}

/** The command, and where it runs if it is not at the root of the project. */
export const aboutService = ({ command, folder }: Service): string => (folder ? `${command}\nPasta: ${folder}` : command)

export function ContainerRow({ container, view, ...row }: RowProps & { container: Container }) {
  const name = containerName(container)
  const menu = useItemMenu(view)
  const { status, ...controls } = useContainerControls(container)
  const usage = useUsage(isActive(container) ? container.id : undefined)
  return (
    <Row
      {...row}
      name={name}
      status={view ? itemStatus(view, status) : status}
      controls={controls}
      usage={usage}
      ports={isActive(container) ? container.ports : []}
      menu={menu}
    >
      {view ? (
        <ItemNote view={view} status={itemStatus(view, status)} origin={originOf(container)} />
      ) : (
        <>
          <ContainerNote container={container} status={status} />
          <span className="service-command" title={originOf(container)}>
            Contêiner · {container.composeProject}
          </span>
        </>
      )}
    </Row>
  )
}

/** An item of an environment that only it can start for now, since Docker has nothing of it. */
export function MissingRow({ view }: { view: ItemView }) {
  const status = itemStatus(view, undefined)
  const menu = useItemMenu(view)
  const origin = view.target.type === 'container' ? view.target.folder : ''
  return (
    <Row name={view.name} status={status} usage={undefined} ports={undefined} menu={menu} current={false} title={MISSING}>
      <ItemNote view={view} status={status} origin={origin} />
    </Row>
  )
}

export const MISSING = 'O contêiner ainda não existe. Ele é criado ao iniciar o ambiente.'

interface ItemNoteProps {
  view: ItemView
  status: ItemStatus
  /** Its command, or where it comes from. */
  origin: string
  /** The ports that it has open now. */
  open?: number[]
  /** Where another column says the project and the port. */
  short?: boolean
}

/** What an environment says of an item, under its name. Why one failed is said at the top, with room for it. */
export function ItemNote({ view, status, origin, open = [], short = false }: ItemNoteProps) {
  const { state } = useStore()
  const { target, project, service, needs, progress } = view
  const kind = target.type === 'service' ? 'Serviço' : 'Contêiner'
  const elsewhere = !short && project !== undefined && project.id !== state.layout.projectId
  const isProblem = status === 'failed' || status === 'blocked'
  const port = short || service?.port == null || open.includes(service.port) ? undefined : service.port
  const detail = isProblem || (status === 'stopping' && progress?.detail === 'Parando.') ? null : progress?.detail
  return (
    <>
      {status !== 'running' && status !== 'stopped' && (
        <span className="service-state" data-status={status}>
          {itemStatusNames[status]}
        </span>
      )}
      {detail && <span className="service-detail">{detail}</span>}
      {!detail && status === 'stopped' && view.container?.exitCode === KILLED && (
        <span className="service-detail">{KILLED_LABEL}</span>
      )}
      <span title={origin}>{elsewhere ? `${kind} · ${project.name}` : kind}</span>
      {port !== undefined && <span title="A porta em que ele fica pronto">porta {port}</span>}
      {needs.length > 0 && (
        <span className="service-needs" title={`Depende de ${needs.join(', ')}`}>
          depende de {needs.join(', ')}
        </span>
      )}
    </>
  )
}

/** Where a container comes from, in full. */
export const originOf = ({ composeProject, folder, files }: Container): string =>
  [`Contêiner do projeto ${composeProject}, do Docker Compose`, ...(files.length > 0 ? files : [folder])].join('\n')

/** Docker ends with this one that takes too long to stop, and the system one that it has no memory for. */
const KILLED = 137
const KILLED_LABEL = 'Encerrado à força, código 137'

/** Its state in words, unless the sign beside its name is enough. */
export function ContainerNote({ container, status }: { container: Container; status: ContainerStatus }) {
  if (status === 'stopped' && container.exitCode === KILLED) return <span className="service-detail">{KILLED_LABEL}</span>
  if (status === 'running' || status === 'stopped') return null
  if (status === 'failed') return <Failure exitCode={container.exitCode} />
  return (
    <span className="service-state" data-status={status}>
      {itemStatusNames[status]}
    </span>
  )
}

function Failure({ exitCode }: { exitCode: number | null }) {
  return <span className="service-failure">{exitCode === null ? 'Falhou' : `Falhou, código ${exitCode}`}</span>
}

interface RowContentProps extends Omit<RowProps, 'view' | 'onOpen'> {
  name: string
  status: ItemStatus
  /** Without any, nothing can be done to it by itself. */
  controls?: Controls
  /** Without it, there is no log. */
  onOpen?: () => void
  usage: MeasuredUsage | undefined
  ports: number[] | undefined
  menu?: MenuItem[]
  /** What goes under its name, before the ports. */
  children: ReactNode
}

export function Row({ name, status, controls, usage, ports, menu, current, title, onOpen, children }: RowContentProps) {
  const { toggle, restart } = controls ?? {}
  return (
    <article className="service-row" aria-label={name}>
      <StatusGlyph status={status} size={14} />
      <div className="service-text">
        {onOpen ? (
          <button className="service-name" title={title} aria-current={current || undefined} onClick={onOpen}>
            {name}
          </button>
        ) : (
          <span className="service-name" title={title}>
            {name}
          </span>
        )}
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
      {toggle && <ToggleButton name={name} toggle={toggle} />}
      <MoreButton name={name} menu={menu} />
    </article>
  )
}

/** Keeps its place without anything to offer. */
export function MoreButton({ name, menu = [] }: { name: string; menu?: MenuItem[] }) {
  if (menu.length === 0) return <span className="no-action" />
  return <MenuButton label={`Mais ações de ${name}`} title="Mais ações" icon="more" items={menu} />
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
