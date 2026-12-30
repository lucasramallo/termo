import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { shownKind } from '../labels'
import { find, type SearchItem, searchItems } from '../state/search'
import { serviceStatus } from '../state/services'
import { keysOf } from '../state/shortcuts'
import { useStore, useStoreContext } from '../state/store'
import { Icon, type IconName } from './Icon'
import { Modal } from './Modal'
import { StatusGlyph } from './StatusGlyph'

/** Finds sessions, projects and actions. The focus stays in the field. */
export function Search() {
  const { state, actions } = useStore()
  const { api, getState } = useStoreContext()
  const id = useId()
  const [query, setQuery] = useState('')
  const items = find(searchItems(state), query)
  // By key, and not by position: the list changes as the agents go on. If the
  // item is gone none is active, and Enter does not open what took its place.
  const [activeKey, setActiveKey] = useState(items[0]?.key)
  const active = items.find(({ key }) => key === activeKey)
  const list = useRef<HTMLUListElement>(null)
  const byMouse = useRef(false)
  const optionId = (item: SearchItem) => `${id}-${item.key}`

  const order = items.map(({ key }) => key).join('\n')
  useLayoutEffect(() => {
    // What the mouse is on would run away from it.
    if (!byMouse.current) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
    byMouse.current = false
  }, [activeKey, order])

  const type = (text: string) => {
    setQuery(text)
    setActiveKey(find(searchItems(getState()), text)[0]?.key)
    if (list.current) list.current.scrollTop = 0
  }

  const choose = (item: SearchItem) => {
    actions.dismissDialog()
    item.run(actions)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    // The keys of an input method, which accepts with Enter.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const at = items.findIndex((item) => item === active)
      const last = items.length - 1
      const next = event.key === 'ArrowDown' ? (at === last ? 0 : at + 1) : at <= 0 ? last : at - 1
      setActiveKey(items[next]?.key)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      // The key that opened the search may still be held down.
      if (active && !event.repeat) choose(active)
    }
  }

  return (
    <Modal className="search" labelledBy={`${id}-title`} onDismiss={actions.dismissDialog}>
      <div
        className="search-box"
        onMouseDown={(event) => {
          if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
        }}
      >
        <h2 id={`${id}-title`} className="visually-hidden">
          Buscar
        </h2>
        <label className="search-field">
          <Icon name="search" size={18} />
          <input
            type="text"
            role="combobox"
            aria-label="Buscar sessão, projeto ou ação"
            aria-autocomplete="list"
            aria-controls={`${id}-list`}
            aria-expanded={items.length > 0}
            aria-activedescendant={active && optionId(active)}
            placeholder="Sessão, projeto ou ação"
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            value={query}
            onChange={(event) => type(event.target.value)}
            onKeyDown={onKeyDown}
          />
        </label>
        {/* Out of the way of Tab, which would stop at what scrolls. */}
        <ul ref={list} id={`${id}-list`} role="listbox" aria-label="Resultados" tabIndex={-1} hidden={items.length === 0}>
          {items.map((item) => (
            <li
              key={item.key}
              id={optionId(item)}
              role="option"
              aria-selected={item === active}
              // Not when the list moves under a mouse that is still.
              onMouseMove={() => {
                if (item === active) return
                byMouse.current = true
                setActiveKey(item.key)
              }}
              onClick={() => choose(item)}
            >
              <Sign item={item} />
              <span className="name">{item.name}</span>
              <span className="note">{item.note}</span>
              {item.shortcut && <kbd>{keysOf(item.shortcut, api.platform)}</kbd>}
            </li>
          ))}
        </ul>
        <p className="no-results" role="status">
          {items.length === 0 && 'Nada com esse nome. Tente o projeto ou o tipo da sessão.'}
        </p>
        <p className="search-keys">
          <span>Setas para escolher</span>
          <span>Enter para abrir</span>
          <span>Esc para fechar</span>
        </p>
      </div>
    </Modal>
  )
}

const actionIcons: Partial<Record<string, IconName>> = {
  'action-now': 'now',
  'action-monitor': 'monitor',
  'action-history': 'history',
  'action-add-project': 'folder',
  'action-shortcuts': 'keyboard',
  'action-panel': 'panel',
  'action-terminals': 'shell'
}

const iconOf = (key: string): IconName => {
  if (key.startsWith('start-environment-')) return 'start'
  if (key.startsWith('stop-environment-')) return 'stop'
  return actionIcons[key] ?? 'plus'
}

function Sign({ item: { session, service, environment, project, key } }: { item: SearchItem }) {
  if (project) return <span className="swatch" style={{ color: project.color }} />
  if (environment) return <StatusGlyph status={environment.status} size={15} />
  if (service) return <StatusGlyph status={serviceStatus(session)} size={15} />
  if (session?.agent) return <StatusGlyph status={session.agent.status} size={15} />
  if (session) return <Icon name={shownKind(session)} size={15} />
  return <Icon name={iconOf(key)} size={15} />
}
