// What the Painel and the panes show of a service.

import type { KeyboardEvent, MouseEvent } from 'react'
import type { Service, Session } from '../../../shared/api'
import { memoryLabel, percentLabel } from '../labels'
import { HISTORY, type MeasuredUsage, useUsage } from '../state/monitor'
import { serviceStatus } from '../state/services'
import { useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { MenuButton } from './MenuButton'
import { StatusGlyph } from './StatusGlyph'

/** Beyond these, how many more there are. */
const MAX_PORTS = 4

/** What can be done now with a service, given its session. */
export function useServiceControls(id: string, session: Session | undefined) {
  const { state, actions } = useStore()
  const status = serviceStatus(session)
  // One on its way can be stopped too, also while the one before it ends.
  const active = status === 'running' || state.starting.includes(id)
  const stopping = status === 'stopping' && !active
  /** For a menu, which closes with the click, and for a button, which stays there. */
  const control = (act: () => void) => {
    const run = (clicks = 1) => {
      if (actions.pressService(id, clicks)) act()
    }
    const button = { onClick: (event: MouseEvent) => run(event.detail), onKeyDown: ignoreHeld }
    return { run: () => run(), button }
  }
  return {
    status,
    toggle: {
      label: active || stopping ? 'Parar' : 'Iniciar',
      icon: active || stopping ? ('stop' as const) : ('start' as const),
      disabled: stopping,
      ...control(() => {
        if (!stopping) void (active ? actions.stopService(id) : actions.startService(id))
      })
    },
    /** For what is stopped it would be the same as to start it. */
    restart: active
      ? { label: 'Reiniciar', icon: 'restart' as const, ...control(() => void actions.restartService(id)) }
      : null
  }
}

/** A key held down clicks over and over, also on what the button turns into. */
function ignoreHeld(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

interface RowProps {
  service: Service
  session: Session | undefined
  /** Its log is the one on screen. */
  current: boolean
  /** A click on its name. */
  title: string
  onOpen: () => void
}

export function ServiceRow({ service, session, current, title, onOpen }: RowProps) {
  const { actions } = useStoreContext()
  const { id, name, command } = service
  const { status, toggle, restart } = useServiceControls(id, session)
  const code = session?.exitCode ?? null
  const usage = useUsage(status === 'running' || status === 'stopping' ? session?.id : undefined)
  return (
    <article className="service-row" aria-label={name}>
      <StatusGlyph status={status} size={14} />
      <div className="service-text">
        <button className="service-name" title={title} aria-current={current || undefined} onClick={onOpen}>
          {name}
        </button>
        <div className="service-line">
          {status === 'failed' && (
            <span className="service-failure">{code === null ? 'Falhou' : `Falhou, código ${code}`}</span>
          )}
          <span className="service-command" title={command}>
            {command}
          </span>
          <Ports name={name} ports={usage?.ports} />
        </div>
      </div>
      <div className="service-numbers" data-measured={usage !== undefined || undefined}>
        <Cpu usage={usage} />
        <Memory usage={usage} />
      </div>
      {restart ? (
        <button className="icon-button" aria-label={`Reiniciar ${name}`} title={restart.label} {...restart.button}>
          <Icon name={restart.icon} size={14} />
        </button>
      ) : (
        <span className="no-action" />
      )}
      <button
        className="service-toggle"
        aria-label={`${toggle.label} ${name}`}
        aria-disabled={toggle.disabled || undefined}
        {...toggle.button}
      >
        {toggle.label}
      </button>
      <MenuButton
        label={`Mais ações de ${name}`}
        title="Mais ações"
        icon="more"
        items={[
          { label: 'Editar', run: () => actions.openService(id) },
          { label: 'Excluir', run: () => actions.requestRemoveService(id) }
        ]}
      />
    </article>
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
