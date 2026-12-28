import '@xterm/xterm/css/xterm.css'
import { memo, useEffect, useEffectEvent, useRef } from 'react'
import type { Session } from '../../../shared/api'
import { useSelector, useStoreContext } from '../state/store'
import { SessionTerminal } from './session-terminal'

interface Props {
  session: Session
  focused: boolean
  /** To read what a service or a container writes, out of the panes. */
  log?: boolean
}

/** Attached to the session while mounted. */
export const TerminalView = memo(function TerminalView({ session, focused, log = false }: Props) {
  const { id, kind } = session
  const exited = session.status === 'exited'
  const { api, actions, getState, claimUnseen } = useStoreContext()
  const focusRequest = useSelector((state) => state.focusRequest)
  const updating = useSelector((state) => state.updating)
  const wasUpdating = useRef(updating)
  const container = useRef<HTMLDivElement>(null)
  const terminal = useRef<SessionTerminal>(null)
  const ofContainer = kind === 'logs'
  const seenRequest = useRef(focusRequest)

  const takeFocus = useEffectEvent((requested: boolean) => {
    if (!focused || getState().dialog) return
    const active = document.activeElement
    // Somebody is typing a name.
    if (active instanceof HTMLInputElement) return
    // On the buttons of its own pane, which must be within reach of the keyboard.
    if (!requested && container.current?.closest('.pane')?.contains(active)) return
    terminal.current?.focus()
  })

  // By id: the session is another object after each change.
  useEffect(() => {
    const opened = new SessionTerminal({
      api,
      id,
      container: container.current!,
      label: ofContainer ? 'Logs do contêiner' : log ? 'Logs do serviço' : 'Terminal',
      readOnly: log,
      claimUnseen: () => claimUnseen(id),
      onOpen: () => takeFocus(false),
      onError: actions.notify,
      // Another one takes its place.
      onRefused: ofContainer ? () => actions.loseLog(id) : actions.notify
    })
    terminal.current = opened
    return () => {
      terminal.current = null
      opened.dispose()
    }
  }, [api, actions, claimUnseen, id, log, ofContainer])

  useEffect(() => terminal.current?.update({ focused, exited, kind }), [id, focused, exited, kind])

  useEffect(() => {
    takeFocus(focusRequest !== seenRequest.current)
    seenRequest.current = focusRequest
  }, [focused, focusRequest])

  useEffect(() => {
    if (wasUpdating.current && !updating) terminal.current?.resume()
    wasUpdating.current = updating
  }, [updating])

  return <div className="terminal-view" ref={container} />
})
