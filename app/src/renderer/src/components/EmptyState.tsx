import { type ReactNode, useEffect, useRef } from 'react'
import { hintProps, type ShortcutId } from '../state/shortcuts'
import { useSelector, useStoreContext } from '../state/store'

interface Props {
  children: ReactNode
  action: string
  /** That does the same as the button. */
  shortcut?: ShortcutId
  onAction: () => void
}

/** A message in the middle of the main area, with what to do about it. */
export function EmptyState({ children, action, shortcut, onAction }: Props) {
  const { platform } = useStoreContext().api
  const button = useRef<HTMLButtonElement>(null)
  const focusRequest = useSelector((state) => state.focusRequest)

  // The last terminal is gone, and the focus with it.
  useEffect(() => {
    if (focusRequest === 0 || document.activeElement !== document.body) return
    if (!button.current?.closest('[hidden]')) button.current?.focus()
  }, [focusRequest])

  return (
    <div className="empty">
      <p>{children}</p>
      <button
        ref={button}
        className="primary"
        {...(shortcut && hintProps(action, shortcut, platform))}
        onClick={onAction}
      >
        {action}
      </button>
    </div>
  )
}
