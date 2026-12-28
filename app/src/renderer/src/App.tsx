import { type ReactNode, useEffect } from 'react'
import type { Session } from '../../shared/api'
import { Alerts } from './components/Alerts'
import { AreaDialog } from './components/AreaDialog'
import { ConfirmDialog } from './components/ConfirmDialog'
import { ConnectionBanner } from './components/ConnectionBanner'
import { EmptyState } from './components/EmptyState'
import { NewSessionDialog } from './components/NewSessionDialog'
import { Now, NowBar } from './components/Now'
import { PaneGrid } from './components/PaneGrid'
import { Search } from './components/Search'
import { SettingsDialog } from './components/SettingsDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { Sidebar } from './components/Sidebar'
import { Toast } from './components/Toast'
import { TopBar } from './components/TopBar'
import { type Store, StoreContext, useStore } from './state/store'
import { updateQuestion } from './labels'
import { type Action, keymap } from './terminal/keymap'
import { TerminalView } from './terminal/TerminalView'

export function App({ store }: { store: Store }) {
  useShortcuts(store)
  useKeptFocus(store)
  return (
    <StoreContext value={store}>
      {/* First, so that the buttons over it are left out of what drags. */}
      <div className="drag-area" />
      <Sidebar />
      <main>
        <ConnectionBanner />
        <Main />
        <Alerts />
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
      return state.view === 'now' ? <NowBar /> : <TopBar />
    case 'ready':
      return (
        <>
          {state.view === 'now' && <Now />}
          {/* Hidden and not gone, so that the terminals stay attached. */}
          <div className="project-view" hidden={state.view === 'now'}>
            {state.projects.length === 0 ? (
              <EmptyState action="Adicionar projeto" onAction={() => void actions.addProject()}>
                Adicione uma pasta para começar.
              </EmptyState>
            ) : (
              <>
                <TopBar />
                <PaneGrid renderTerminal={renderTerminal} />
              </>
            )}
          </div>
        </>
      )
  }
}

const renderTerminal = (session: Session, focused: boolean): ReactNode => (
  <TerminalView session={session} focused={focused} />
)

const everywhere = new Set<Action['type']>([
  'new-session',
  'create-session',
  'search',
  'settings',
  'shortcuts',
  'next-waiting',
  'last-session',
  'cycle-project',
  'toggle-now',
  'areas'
])

/** The shortcuts that work wherever the focus is. Copying and pasting are of each terminal. */
function useShortcuts({ api, actions, getState }: Store) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = keymap(event, api.platform, false)
      const run = action && shortcut(action, actions)
      if (!run) {
        // Typed for the session that is on its way, and not for the one that is still there.
        if (getState().creating > 0 && document.activeElement?.closest('.terminal-view')) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        return
      }
      // In a field, of a dialog or for a name, the arrows select the text.
      const field = document.activeElement instanceof HTMLInputElement ? document.activeElement : undefined
      if (field && event.key.startsWith('Arrow')) return
      event.preventDefault()
      // As a dialog does, an open menu waits for an answer.
      const inMenu = document.activeElement?.closest('[role="menu"]')
      const { dialog, view } = getState()
      // The others are for the panes, which `now` hides.
      const applies = everywhere.has(action.type) || view === 'project'
      if (event.repeat || dialog || inMenu || !applies) return
      // A name being typed is saved. The terminals would leave the focus in it.
      if (action.type !== 'rename-session') field?.blur()
      run()
    }
    // In the capture phase, which no component can stop.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [api, actions, getState])
}

/** After a click where nothing takes the focus, typing goes on in the terminal, or in what is in its place. */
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
    case 'create-session':
      return () => void actions.createInCurrentProject(action.kind)
    case 'close-session':
      return actions.closeFocusedSession
    case 'rename-session':
      return actions.renameFocusedSession
    case 'cycle-session':
      return () => actions.cycleSession(action.step)
    case 'last-session':
      return actions.showLastSession
    case 'search':
      return actions.openSearch
    case 'next-waiting':
      return actions.showNextWaiting
    case 'cycle-project':
      return () => actions.cycleProject(action.step)
    case 'toggle-now':
      return actions.toggleNow
    case 'areas':
      return actions.openAreas
    case 'settings':
      return actions.openSettings
    case 'shortcuts':
      return actions.openShortcuts
    case 'focus-toward':
      return () => actions.focusToward(action.direction)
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
    case 'update': {
      const running = state.sessions.filter(({ status }) => status === 'running').length
      return (
        <ConfirmDialog
          message={updateQuestion(running)}
          confirm="Encerrar e atualizar"
          onConfirm={() => void actions.update(true)}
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
    case 'area':
      return <AreaDialog area={dialog.area} projectId={dialog.projectId} />
    case 'settings':
      return <SettingsDialog />
    case 'search':
      return <Search />
    case 'shortcuts':
      return <ShortcutsDialog />
    default:
      return null
  }
}
