import { type ReactNode, useLayoutEffect, useRef } from 'react'
import { useStoreContext } from '../state/store'

interface Props {
  className: string
  /** Id of its title. */
  labelledBy: string
  /** With Esc or a click outside. */
  onDismiss: () => void
  children: ReactNode
}

/** Open while mounted. What has `data-autofocus` gets the focus. */
export function Modal({ className, labelledBy, onDismiss, children }: Props) {
  const { actions } = useStoreContext()
  const dialog = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    // Only closing it gives the focus back to where it was.
    return () => {
      element.close()
      // Unless that is gone, as the terminal of a session that ended.
      queueMicrotask(() => {
        if (document.activeElement === document.body) actions.focusTerminal()
      })
    }
  }, [actions])

  return (
    <dialog
      ref={dialog}
      aria-labelledby={labelledBy}
      onCancel={(event) => {
        event.preventDefault()
        onDismiss()
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onDismiss()
      }}
    >
      <div className={className}>{children}</div>
    </dialog>
  )
}
