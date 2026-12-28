import { useState } from 'react'
import { Icon, type IconName } from './Icon'
import { Menu, type MenuAnchor, type MenuItem } from './Menu'

interface Props {
  className?: string
  /** Of the button and of its menu. */
  label: string
  title: string
  icon: IconName
  items: MenuItem[]
}

/** A button with a sign that opens a menu below it. */
export function MenuButton({ className, label, title, icon, items }: Props) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  return (
    <>
      <button
        className={['icon-button', className].filter(Boolean).join(' ')}
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onMouseDown={(event) => {
          // Taking the focus would close the menu, and the click open it again.
          if (menu) event.preventDefault()
        }}
        onClick={({ currentTarget: opener }) => {
          const { left, top, bottom } = opener.getBoundingClientRect()
          setMenu(menu ? null : { opener, left, top: top - 4, bottom: bottom + 4 })
          if (menu) opener.focus()
        }}
      >
        <Icon name={icon} size={14} />
      </button>
      {menu && <Menu label={label} anchor={menu} items={items} onClose={() => setMenu(null)} />}
    </>
  )
}
