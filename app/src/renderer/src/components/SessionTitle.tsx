import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import type { Session } from '../../../shared/api'
import { useStore } from '../state/store'

const MAX_TITLE = 80

/** The state of a title that turns into a field on a double click or F2. */
export function useRename(session: Session) {
  const { actions } = useStore()
  const [editing, setEditing] = useState(false)
  // The name of a service is changed with its command.
  const start = () => (session.serviceId != null ? actions.openService(session.serviceId) : setEditing(true))
  return {
    editing,
    start,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== 'F2' || editing) return
      event.preventDefault()
      start()
    },
    finish: (title: string | null) => {
      setEditing(false)
      const name = title?.trim()
      if (name && name !== session.title) void actions.renameSession(session.id, name)
    }
  }
}

/** Calls `onFinish` once, with null when the person gives up. */
export function RenameField({ title, onFinish }: { title: string; onFinish: (title: string | null) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const finished = useRef(false)

  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [])

  const finish = (value: string | null) => {
    if (finished.current) return
    finished.current = true
    onFinish(value)
  }

  return (
    <input
      ref={field}
      className="rename"
      aria-label="Nome da sessão"
      defaultValue={title}
      maxLength={MAX_TITLE}
      spellCheck={false}
      onBlur={(event) => finish(event.currentTarget.value)}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Enter also accepts what an input method suggests.
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') {
          // The rest of the key would click the button that takes the focus.
          event.preventDefault()
          finish(event.currentTarget.value)
        }
        if (event.key === 'Escape') finish(null)
      }}
    />
  )
}
