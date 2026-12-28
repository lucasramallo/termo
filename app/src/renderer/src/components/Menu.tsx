import { type KeyboardEvent, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'
import { useStoreContext } from '../state/store'
import { Icon, type IconName } from './Icon'

/** Between the menu and the edge of the window, in pixels. */
const MARGIN = 8

/** What opened it, and the place to open below of, or above if it does not fit. */
export interface MenuAnchor {
  opener: HTMLElement
  left: number
  top: number
  bottom: number
}

export interface MenuItem {
  label: string
  icon?: IconName
  run: () => void
}

interface Props {
  label: string
  anchor: MenuAnchor
  items: MenuItem[]
  onClose: () => void
}

/** Open while mounted. It takes the focus, and closes when it loses it: so there is only one. */
export function Menu({ label, anchor, items, onClose }: Props) {
  const { actions } = useStoreContext()
  const menu = useRef<HTMLDivElement>(null)
  const { opener } = anchor

  // The focus goes on from there: to what was clicked, or to what an item shows.
  const close = () => {
    opener.focus({ preventScroll: true })
    onClose()
  }

  useLayoutEffect(() => {
    const element = menu.current!
    const { offsetWidth: width, offsetHeight: height } = element
    const left = Math.min(anchor.left, window.innerWidth - MARGIN - width)
    const fitsBelow = anchor.bottom + height <= window.innerHeight - MARGIN
    const top = fitsBelow ? anchor.bottom : anchor.top - height
    element.style.left = `${Math.max(MARGIN, left)}px`
    element.style.top = `${Math.max(MARGIN, top)}px`
  }, [anchor])

  useLayoutEffect(() => {
    menu.current!.querySelector('button')?.focus({ preventScroll: true })
    return () => {
      // Its session or project is gone, and what opened it too.
      queueMicrotask(() => {
        if (document.activeElement === document.body) actions.focusTerminal()
      })
    }
  }, [actions])

  const onPointerDown = useEffectEvent((event: PointerEvent) => {
    const target = event.target as Node
    // A click on what opened it is for that to handle.
    if (menu.current?.contains(target) || (event.button === 0 && opener.contains(target))) return
    close()
  })
  const onScroll = useEffectEvent((event: Event) => {
    if ((event.target as Node).contains(opener)) close()
  })
  const onLeave = useEffectEvent(close)

  useEffect(() => {
    const listeners = new AbortController()
    // In the capture phase, which no component can stop.
    const options = { capture: true, signal: listeners.signal }
    window.addEventListener('pointerdown', (event) => onPointerDown(event), options)
    window.addEventListener('scroll', (event) => onScroll(event), options)
    window.addEventListener('resize', () => onLeave(), options)
    // Not in the capture phase, where it would hear of every element too.
    window.addEventListener('blur', () => onLeave(), { signal: listeners.signal })
    return () => listeners.abort()
  }, [])

  const onKeyDown = (event: KeyboardEvent) => {
    // Of the shortcuts, which wait for the menu to close.
    if (event.ctrlKey || event.altKey || event.metaKey) return
    const buttons = [...menu.current!.querySelectorAll('button')]
    const at = buttons.findIndex((button) => button === document.activeElement)
    const last = buttons.length - 1
    const next = { ArrowDown: at === last ? 0 : at + 1, ArrowUp: at <= 0 ? last : at - 1, Home: 0, End: last }[event.key]
    if (next !== undefined) {
      event.preventDefault()
      buttons[next]!.focus({ preventScroll: true })
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      // Tab then goes on from what opened it.
      close()
    } else if (event.repeat) {
      // The key that opened it, still held down, would choose the first item.
      event.preventDefault()
    }
  }

  return (
    <div
      ref={menu}
      className="menu"
      role="menu"
      aria-label={label}
      // A click between the items does not take the focus out.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onClose()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {items.map(({ label, icon, run }) => (
        <button
          key={label}
          role="menuitem"
          tabIndex={-1}
          onMouseEnter={(event) => event.currentTarget.focus({ preventScroll: true })}
          onClick={() => {
            close()
            run()
          }}
        >
          {icon && <Icon name={icon} size={14} />}
          {label}
        </button>
      ))}
    </div>
  )
}
