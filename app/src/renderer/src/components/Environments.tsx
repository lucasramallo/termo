// What the Painel and the Monitor show of an environment: how it goes, what
// went wrong, and what is in it.

import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'
import { environmentLabel, listLabel } from '../labels'
import { type EnvironmentView, environmentState, type ItemView } from '../state/environments'
import { sessionOf } from '../state/services'
import { useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { MenuButton } from './MenuButton'
import { ContainerRow, type Control, MissingRow, ServiceRow, useControl } from './Services'
import { StatusGlyph } from './StatusGlyph'

/** Brings it into sight, with the focus, when the search or something else asked for it. */
export function useSought(id: string, place: RefObject<HTMLElement | null>): void {
  const { state, actions } = useStore()
  const { sought, view } = state
  useEffect(() => {
    // Of the two places that may have it, the one on screen.
    if (sought !== id || !place.current || place.current.closest('[hidden]')) return
    place.current.focus({ preventScroll: true })
    place.current.scrollIntoView({ block: 'nearest' })
    actions.foundEnvironment()
  }, [sought, view, id, place, actions])
}

/** Not for an engine without them. */
export function NewEnvironmentButton() {
  const { state, actions } = useStore()
  if (state.environments === null) return null
  return (
    <button className="quiet" aria-haspopup="dialog" onClick={() => actions.openEnvironment(null)}>
      <Icon name="plus" size={14} />
      Novo ambiente
    </button>
  )
}

/** In the Painel of each project that is in it. */
export function EnvironmentGroup({ view, logged }: { view: EnvironmentView; logged: string | undefined }) {
  const { id } = view.environment
  const place = useRef<HTMLElement>(null)
  useSought(id, place)
  return (
    <section ref={place} className="environment" tabIndex={-1} aria-label={`Ambiente ${view.environment.name}`}>
      <EnvironmentHeader view={view} />
      <EnvironmentProblems view={view} />
      {view.items.map((item) => (
        <ItemRow key={item.key} item={item} logged={logged} />
      ))}
    </section>
  )
}

function ItemRow({ item, logged }: { item: ItemView; logged: string | undefined }) {
  const { state, actions } = useStore()
  const { service, container } = item
  const row = (id: string) => ({
    view: item,
    current: id === logged,
    title: 'Ver os logs',
    onOpen: () => actions.showLog(id)
  })
  if (service) return <ServiceRow service={service} session={sessionOf(state.sessions, service.id)} {...row(service.id)} />
  if (container) return <ContainerRow container={container} {...row(container.id)} />
  return <MissingRow view={item} />
}

/** Its name, how it is, and what can be done to all of it. */
export function EnvironmentHeader({ view }: { view: EnvironmentView }) {
  const { state, actions } = useStore()
  const { id, name } = view.environment
  // A service may have the same id.
  const control = useControl(`environment ${id}`)
  const now = environmentState(view)
  const asked = state.asked[id]?.how
  const isAsked = asked !== undefined
  const start = control(now.active ? 'Iniciar o que falta' : 'Iniciar tudo', 'start', isAsked, () =>
    void actions.startEnvironment(id)
  )
  const stop = control('Parar tudo', 'stop', isAsked || now.status === 'stopping', () => void actions.stopEnvironment(id))
  const header = useRef<HTMLDivElement>(null)
  // The button that was pressed gives its place to the other one, which takes the focus.
  const pressed = useRef(false)
  useLayoutEffect(() => {
    if (!pressed.current || header.current?.contains(document.activeElement)) return
    if (document.activeElement === document.body) header.current?.querySelector<HTMLElement>('.secondary')?.focus()
    else pressed.current = false
  })
  const isStarting = now.status === 'starting'
  return (
    <div ref={header} className="environment-header" onClick={() => (pressed.current = true)}>
      <StatusGlyph status={now.status} size={14} decorative />
      <div className="environment-name">
        <h3 title={name}>{name}</h3>
        <span className="environment-state" role="status">
          {environmentLabel(now)}
        </span>
      </div>
      {!now.busy && !isAsked && !now.canStop && (
        <button className="quiet" aria-label={`Excluir o ambiente ${name}`} onClick={() => actions.requestRemoveEnvironment(id)}>
          Excluir
        </button>
      )}
      {(now.canStart || asked === 'start') && !isStarting && <AllButton name={name} control={start} />}
      {(now.canStop || now.status === 'stopping') && (isStarting || asked !== 'start') && (
        <AllButton name={name} control={stop} />
      )}
      {now.busy || isAsked ? (
        <span className="no-action" />
      ) : (
        <MenuButton
          label={`Mais ações do ambiente ${name}`}
          title="Mais ações"
          icon="more"
          items={[
            { label: 'Editar', run: () => actions.openEnvironment(id) },
            { label: 'Excluir ambiente', run: () => actions.requestRemoveEnvironment(id) }
          ]}
        />
      )}
    </div>
  )
}

function AllButton({ name, control }: { name: string; control: Control }) {
  return (
    <button className="secondary" aria-label={`${control.label}: ${name}`} {...control.button}>
      {control.label}
    </button>
  )
}

/** What to do about a failure, by its code. */
const advice: Partial<Record<string, string>> = {
  port_in_use: 'Encerre quem usa a porta, ou mude a do serviço, e inicie de novo.',
  timeout: 'Veja os logs dele para saber por quê.',
  docker_failed: 'Confira o Docker e inicie de novo.'
}

/** Why something did not start, with room to say it. What only waited for that comes together. */
export function EnvironmentProblems({ view }: { view: EnvironmentView }) {
  const { actions } = useStoreContext()
  const { failed, blocked, busy } = environmentState(view)
  if (failed.length + blocked.length === 0) return null
  return (
    <ul className="environment-problems" aria-label={`Problemas do ambiente ${view.environment.name}`}>
      {failed.map(({ key, name, progress, container, target }) => (
        <li key={key}>
          <strong>{name}</strong> {progress?.detail ?? 'Falhou.'} {advice[progress?.code ?? '']}
          {/* With nothing to start or stop by itself, this is the way out. */}
          {container === undefined && target.type === 'container' && !busy && (
            <>
              {' '}
              <button
                className="environment-remove"
                aria-label={`Remover ${name} do ambiente ${view.environment.name}`}
                onClick={() => actions.requestRemoveItem(view.environment.id, key)}
              >
                Remover do ambiente
              </button>
            </>
          )}
        </li>
      ))}
      {blocked.length > 0 && failed.length > 0 && (
        <li>Por isso {blocked.length === 1 ? 'não iniciou' : 'não iniciaram'}: {listLabel(blocked.map(({ name }) => name))}.</li>
      )}
      {failed.length === 0 &&
        blocked.map(({ key, name, progress }) => (
          <li key={key}>
            <strong>{name}</strong> {progress?.detail ?? 'Não iniciou.'}
          </li>
        ))}
    </ul>
  )
}
