import { type ReactNode, useEffect } from 'react'
import type { Session } from '../../shared/api'
import { ConfirmDialog } from './components/ConfirmDialog'
import { ConnectionBanner } from './components/ConnectionBanner'
import { EmptyState } from './components/EmptyState'
import { NewSessionDialog } from './components/NewSessionDialog'
import { PaneGrid } from './components/PaneGrid'
import { Sidebar } from './components/Sidebar'
import { Toast } from './components/Toast'
import { TopBar } from './components/TopBar'
import { type Store, StoreContext, useStore } from './state/store'
import { type Action, keymap } from './terminal/keymap'
import { TerminalView } from './terminal/TerminalView'

export function App({ store }: { store: Store }) {
  useShortcuts(store)
  useKeptFocus(store)
  return (
    <StoreContext value={store}>
      <Sidebar />
      <main>
        <ConnectionBanner />
        <Main />
      </main>
      <Dialogs />
      <Toast />
    </StoreContext>
  )
}

function Main() {
  const { state, actions } = useStore()
  switch (state.phase) {
    case 'connecting':
      return (
        <p className="connecting" role="status">
          Conectando ao motor…
        </p>
      )
    case 'failed':
      return (
        <div className="failure" role="alert">
          <EmptyState action="Tentar de novo" onAction={() => void actions.restart()}>
            {state.failure}
          </EmptyState>
        </div>
      )
    case 'lost':
      return <TopBar />
    case 'ready':
      if (state.projects.length === 0) {
        return (
          <EmptyState action="Adicionar projeto" onAction={() => void actions.addProject()}>
            Adicione uma pasta para começar.
          </EmptyState>
        )
      }
      return (
        <>
          <TopBar />
          <PaneGrid renderTerminal={renderTerminal} />
        </>
      )
  }
}

const renderTerminal = (session: Session, focused: boolean): ReactNode => (
  <TerminalView session={session} focused={focused} />
)

/** The shortcuts that work wherever the focus is. Copying and pasting are of each terminal. */
function useShortcuts({ api, actions, getState }: Store) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = keymap(event, api.platform, false)
      const run = action && shortcut(action, actions)
      if (!run) return
      event.preventDefault()
      // As a dialog does, an open menu waits for an answer.
      const inMenu = document.activeElement?.closest('[role="menu"]')
      if (!event.repeat && !getState().dialog && !inMenu) run()
    }
    // In the capture phase, which no component can stop.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [api, actions, getState])
}

/** After a click where nothing takes the focus, typing goes on in the terminal. */
function useKeptFocus({ actions, getState }: Store) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget) return
      clearTimeout(timer)
      // Once the browser is done with the click. When the window loses the
      // focus, the active element is still the same.
      timer = setTimeout(() => {
        if (document.activeElement === document.body && !getState().dialog) actions.focusTerminal()
      })
    }
    document.addEventListener('focusout', onFocusOut)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [actions, getState])
}

function shortcut(action: Action, actions: Store['actions']): (() => void) | undefined {
  switch (action.type) {
    case 'new-session':
      return actions.openNewSession
    case 'hide-pane':
      return actions.hideFocusedPane
    case 'toggle-maximized':
      return () => actions.toggleMaximized()
    case 'focus-pane':
      return () => actions.focusPaneAt(action.position)
    default:
      return undefined
  }
}

function Dialogs() {
  const { state, actions } = useStore()
  const { dialog } = state
  switch (dialog?.type) {
    case 'new-session':
      return <NewSessionDialog projectId={dialog.projectId} />
    case 'close-session': {
      const title = state.sessions.find(({ id }) => id === dialog.id)?.title
      return (
        <ConfirmDialog
          message={`Encerrar ${title}? O processo será finalizado.`}
          confirm="Encerrar"
          onConfirm={() => void actions.closeSession(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    case 'remove-project': {
      const name = state.projects.find(({ id }) => id === dialog.id)?.name
      return (
        <ConfirmDialog
          message={`Remover ${name}? As sessões encerradas saem da lista. A pasta continua no disco.`}
          confirm="Remover"
          onConfirm={() => void actions.removeProject(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    default:
      return null
  }
}
