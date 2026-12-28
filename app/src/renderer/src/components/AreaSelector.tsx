import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { projectsLabel } from '../labels'
import { knowsAreas, listAreas } from '../state/areas'
import { hintProps } from '../state/shortcuts'
import { useStore, useStoreContext } from '../state/store'
import { Icon, Logo } from './Icon'
import { Menu, type MenuAnchor, type MenuItem } from './Menu'

/** Between the button and the list, in pixels. */
const GAP = 6

/** Which projects are on screen. Only the name of Termo while there is nothing to separate. */
export function AreaSelector() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const { phase, projects, layout, areasRequest } = state
  const area = layout.area ?? null
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const button = useRef<HTMLButtonElement>(null)

  const open = (returnTo?: HTMLElement) => {
    const opener = button.current!
    const { top, bottom } = opener.getBoundingClientRect()
    const { left } = opener.parentElement!.getBoundingClientRect()
    setMenu({ opener, returnTo, left, top: top - GAP, bottom: bottom + GAP })
  }

  const seenRequest = useRef(areasRequest)
  const answerRequest = useEffectEvent(() => {
    // The way back is to the terminal, or to wherever the person was.
    if (button.current) open(document.activeElement as HTMLElement)
  })
  // Before anything else is typed, which would go to the terminal.
  useLayoutEffect(() => {
    if (areasRequest !== seenRequest.current) answerRequest()
    seenRequest.current = areasRequest
  }, [areasRequest])

  if (phase !== 'ready' || !knowsAreas(projects)) {
    return (
      <div className="area-name">
        <Logo />
        <span className="name">{area ?? 'Termo'}</span>
      </div>
    )
  }

  const name = area ?? 'Todas as áreas'
  const item = (label: string, value: string | null, count: number): MenuItem => ({
    label,
    count: { value: count, label: projectsLabel(count) },
    checked: value === area,
    run: () => actions.chooseArea(value)
  })
  const items: MenuItem[] = [
    item('Todas as áreas', null, projects.length),
    ...listAreas(projects).map(({ name, count }) => ({
      ...item(name, name, count),
      id: `area ${name}`,
      side: { label: `Editar ${name}`, icon: 'pencil' as const, run: () => actions.openArea(name) }
    }))
  ]
  return (
    <div className="area-place">
      <button
        ref={button}
        className="area-name"
        aria-label={`Área: ${name}`}
        {...hintProps(`Área: ${name}`, 'areas', platform)}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onMouseDown={(event) => {
          // Taking the focus would close the menu, and the click open it again.
          if (menu) event.preventDefault()
        }}
        onClick={({ currentTarget }) => {
          if (!menu) return open()
          setMenu(null)
          currentTarget.focus()
        }}
      >
        <Logo />
        <span className="name">{name}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      {menu && (
        <Menu
          className="area-menu"
          label="Áreas"
          anchor={menu}
          items={items}
          end={[{ label: 'Nova área', icon: 'plus', run: () => actions.openArea(null) }]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}
