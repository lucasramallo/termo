import { Fragment, type KeyboardEvent, useId, useRef, useState } from 'react'
import { knowsAreas } from '../state/areas'
import { findShortcuts, keyGroupsOf, type ShortcutGroup, shortcuts } from '../state/shortcuts'
import { useSelector, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { Modal } from './Modal'

const groupNames: Record<ShortcutGroup, string> = {
  sessions: 'Sessões',
  panes: 'Painéis',
  projects: 'Projetos e áreas',
  terminal: 'Terminal',
  general: 'Geral'
}
const groups = Object.keys(groupNames) as ShortcutGroup[]

/** About a row. */
const ARROW_STEP = 36

/** All the shortcuts, to read and to filter. The focus stays in the field, whose arrows scroll the list. */
export function ShortcutsDialog() {
  const { api, actions } = useStoreContext()
  const id = useId()
  const [query, setQuery] = useState('')
  // Without areas, or without services, their key does nothing.
  const hasAreas = useSelector(({ projects }) => knowsAreas(projects))
  const hasServices = useSelector(({ services }) => services !== null)
  const available = shortcuts.filter(
    ({ action }) => (hasAreas || action !== 'areas') && (hasServices || action !== 'toggle-panel')
  )
  const found = findShortcuts(query, api.platform, available)
  const list = useRef<HTMLDivElement>(null)

  const type = (text: string) => {
    setQuery(text)
    list.current!.scrollTop = 0
  }

  const onKeyDown = (event: KeyboardEvent) => {
    // The keys of an input method, which chooses with the arrows.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return
    const element = list.current!
    // With a row in common between two pages.
    const page = element.clientHeight - ARROW_STEP
    const steps: Partial<Record<string, number>> = {
      ArrowDown: ARROW_STEP,
      ArrowUp: -ARROW_STEP,
      PageDown: page,
      PageUp: -page
    }
    const step = steps[event.key]
    if (step === undefined) return
    event.preventDefault()
    element.scrollTop += step
  }

  return (
    <Modal className="search shortcuts" labelledBy={`${id}-title`} onDismiss={actions.dismissDialog}>
      <div
        className="search-box"
        onMouseDown={(event) => {
          if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
        }}
      >
        <header>
          <h2 id={`${id}-title`}>Atalhos</h2>
          <button className="icon-button" aria-label="Fechar" title="Fechar" onClick={actions.dismissDialog}>
            <Icon name="close" size={14} />
          </button>
        </header>
        <label className="search-field">
          <Icon name="search" size={16} />
          <input
            type="text"
            aria-label="Filtrar atalhos"
            aria-controls={`${id}-list`}
            placeholder="Filtrar por nome ou teclas"
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            value={query}
            onChange={(event) => type(event.target.value)}
            onKeyDown={onKeyDown}
          />
        </label>
        {/* Out of the way of Tab, which would stop at what scrolls. */}
        <div ref={list} id={`${id}-list`} className="shortcut-groups" tabIndex={-1} hidden={found.length === 0}>
          {groups.map((group) => {
            const items = found.filter((shortcut) => shortcut.group === group)
            if (items.length === 0) return null
            return (
              <Fragment key={group}>
                <h3 id={`${id}-${group}`}>{groupNames[group]}</h3>
                <ul aria-labelledby={`${id}-${group}`}>
                  {items.map((shortcut) => (
                    <li key={shortcut.id}>
                      <span className="name">{shortcut.label}</span>
                      <Keys groups={keyGroupsOf(shortcut.id, api.platform)} />
                    </li>
                  ))}
                </ul>
              </Fragment>
            )
          })}
        </div>
        <p className="no-results" role="status">
          {found.length === 0 && 'Nenhum atalho com esse nome ou essas teclas.'}
        </p>
      </div>
    </Modal>
  )
}

function Keys({ groups }: { groups: string[][] }) {
  return (
    <span className="keys">
      {groups.map((keys) => (
        <kbd key={keys.join('+')}>
          {keys.map((key) => (
            // The space is for who hears or copies it.
            <Fragment key={key}>
              <kbd>{key}</kbd>{' '}
            </Fragment>
          ))}
        </kbd>
      ))}
    </span>
  )
}
