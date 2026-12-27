import type { ReactNode } from 'react'

interface Props {
  children: ReactNode
  action: string
  onAction: () => void
}

/** A message in the middle of the main area, with what to do about it. */
export function EmptyState({ children, action, onAction }: Props) {
  return (
    <div className="empty">
      <p>{children}</p>
      <button className="primary" onClick={onAction}>
        {action}
      </button>
    </div>
  )
}
