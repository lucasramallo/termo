import { type KeyboardEvent, type MouseEvent, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'
import type { Color } from '../../../shared/api'
import { useStoreContext } from '../state/store'
import { Icon, type IconName } from './Icon'

/** Between the menu and the edge of the window, in pixels. */
const MARGIN = 8

/** What opened it, and the place to open below of, or above if it does not fit. */
export interface MenuAnchor {
  opener: HTMLElement
  /** What gets the focus back, if it is not the opener. */
  returnTo?: HTMLElement
  left: number
  top: number
  bottom: number
}

export interface MenuItem {
  /** If its label may be the same as that of another. */
  id?: string
  label: string
  icon?: IconName
  /** A mark in the place of the icon. */
  swatch?: Color | null
  /** The keys that do the same, only to be seen. */
  keys?: string
  /** Shown as a number, and heard as the label. */
  count?: { value: number; label: string }
  /** In a list to choose one from: if it is the one chosen. */
  checked?: boolean
  /** A second button in its row, to the right. */
  side?: { label: string; icon: IconName; run: () => void }
  run: () => void
}

interface Props {
  className?: string
  label: string
  /** Text at the top. */
  title?: string
  anchor: MenuAnchor
  items: MenuItem[]
  /** After the others and apart, always in sight in a list that scrolls. */
  end?: MenuItem[]
  onClose: () => void
}

/** Open while mounted. It takes the focus, and closes when it loses it: so there is only one. */
export function Menu({ className, label, title, anchor, items, end, onClose }: Props) {
  const { actions } = useStoreContext()
  const menu = useRef<HTMLDivElement>(null)
  const { opener, returnTo } = anchor

  // The focus goes on from there: to what was clicked, or to what an item shows.
  const close = () => {
    const back = returnTo ?? opener
    back.focus({ preventScroll: true })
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
    focusItem(menu.current!.querySelector('[aria-checked="true"]') ?? menu.current!.querySelector('button'))
    return () => {
      // Its session or project is gone, and what opened it too.
      queueMicrotask(() => {
        if (document.activeElement === document.body) actions.focusTerminal()
      })
    }
  }, [actions])

  // The item that had it is gone, and the keys would go nowhere.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) focusItem(menu.current!.querySelector('button'))
  })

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
    const rows = [...menu.current!.querySelectorAll('.menu-row')]
    const at = rows.findIndex((row) => row.contains(document.activeElement))
    const last = rows.length - 1
    const next = { ArrowDown: at === last ? 0 : at + 1, ArrowUp: at <= 0 ? last : at - 1, Home: 0, End: last }[event.key]
    if (next !== undefined) {
      event.preventDefault()
      focusItem(rows[next]!.querySelector('button'))
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const buttons = rows[at]?.querySelectorAll('button')
      focusItem((event.key === 'ArrowLeft' ? buttons?.[0] : buttons?.[buttons.length - 1]) ?? null)
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      // Tab then goes on from what opened it.
      close()
    } else if (event.repeat) {
      // The key that opened it, still held down, would choose the first item.
      event.preventDefault()
    }
  }

  const button = (item: Pick<MenuItem, 'label' | 'run'>) => ({
    tabIndex: -1,
    // Not when the menu opens or scrolls under a mouse that is still.
    onMouseMove: ({ currentTarget }: MouseEvent<HTMLElement>) => {
      if (currentTarget !== document.activeElement) currentTarget.focus({ preventScroll: true })
    },
    onClick: () => {
      close()
      item.run()
    }
  })
  const row = (item: MenuItem) => {
    const { id, label, icon, swatch, keys, count, checked, side } = item
    return (
      <div key={id ?? label} className="menu-row" role="none">
        <button
          role={checked === undefined ? 'menuitem' : 'menuitemradio'}
          aria-checked={checked}
          aria-label={count && `${label}, ${count.label}`}
          // The names that a person gives may not fit.
          title={checked === undefined ? undefined : label}
          {...button(item)}
        >
          {icon && <Icon name={icon} size={14} />}
          {swatch !== undefined && <span className="mark" data-color={swatch ?? undefined} />}
          <span className="name">{label}</span>
          {keys && (
            <span className="menu-keys" aria-hidden="true">
              {keys}
            </span>
          )}
          {count && <span className="menu-count">{count.value}</span>}
        </button>
        {side && (
          <button className="menu-side" role="menuitem" aria-label={side.label} title={side.label} {...button(side)}>
            <Icon name={side.icon} size={14} />
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      ref={menu}
      className={['menu', className].filter(Boolean).join(' ')}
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
      {title !== undefined && (
        <p className="menu-title" aria-hidden="true">
          {title}
        </p>
      )}
      <div className="menu-items" role="none">
        {items.map(row)}
      </div>
      {end && (
        <div className="menu-end" role="none">
          {end.map(row)}
        </div>
      )}
    </div>
  )
}

/** Only the list scrolls, to where the item is in sight. */
function focusItem(item: HTMLElement | null): void {
  item?.focus({ preventScroll: true })
  item?.scrollIntoView?.({ block: 'nearest' })
}
