import { type ReactNode, useEffect } from 'react'
import type { Session } from '../../shared/api'
import { Alerts } from './components/Alerts'
import { AreaDialog } from './components/AreaDialog'
import { ConfirmDialog } from './components/ConfirmDialog'
import { AdoptDialog } from './components/Detected'
import { ConnectionBanner } from './components/ConnectionBanner'
import { EnvironmentDialog } from './components/EnvironmentDialog'
import { EmptyState } from './components/EmptyState'
import { History } from './components/History'
import { Monitor } from './components/Monitor'
import { NewSessionDialog } from './components/NewSessionDialog'
import { Now } from './components/Now'
import { PageBar } from './components/PageBar'
import { PaneGrid } from './components/PaneGrid'
import { Panel } from './components/Panel'
import { RequestDialog } from './components/Requests'
import { Search } from './components/Search'
import { ServiceDialog } from './components/ServiceDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { Sidebar } from './components/Sidebar'
import { Toast } from './components/Toast'
import { TopBar } from './components/TopBar'
import { showsPanel, showsPanes, type Store, StoreContext, useStore } from './state/store'
import { servicesOf, sessionOf } from './state/services'
import { environmentsWith, viewsOf } from './state/environments'
import { leavesLabel, removeItemQuestion, updateQuestion } from './labels'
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

const pageNames = { now: 'Agora', monitor: 'Monitor', history: 'Histórico' }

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
      if (state.view === 'project') return <TopBar />
      return <PageBar title={pageNames[state.view]} />
    case 'ready':
      return (
        <>
          {state.view === 'now' && <Now />}
          {state.view === 'monitor' && <Monitor />}
          {state.view === 'history' && <History />}
          {/* Hidden and not gone, so that the terminals stay attached. */}
          <div className="project-view" hidden={state.view !== 'project'}>
            {state.projects.length === 0 ? (
              <EmptyState action="Adicionar projeto" onAction={() => void actions.addProject()}>
                Adicione uma pasta para começar.
              </EmptyState>
            ) : (
              <>
                <TopBar />
                {showsPanel(state) && <Panel />}
                {/* The same for what the Painel is over. */}
                <div className="project-panes" hidden={showsPanel(state)}>
                  <PaneGrid renderTerminal={renderTerminal} />
                </div>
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
  'toggle-monitor',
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
      const state = getState()
      // The others are for the panes, which the other screens and the Painel hide.
      const applies =
        everywhere.has(action.type) || showsPanes(state) || (action.type === 'toggle-panel' && state.view === 'project')
      if (event.repeat || state.dialog || inMenu || !applies) return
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
    case 'toggle-monitor':
      return actions.toggleMonitor
    case 'toggle-panel':
      return actions.togglePanel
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
      return <NewSessionDialog projectId={dialog.projectId} service={dialog.service} />
    case 'close-session': {
      const { title, kind } = state.sessions.find(({ id }) => id === dialog.id) ?? {}
      const what =
        kind === 'service' ? 'O serviço para e continua cadastrado no Painel.' : 'O processo será finalizado.'
      return (
        <ConfirmDialog
          message={`Encerrar ${title}? ${what}`}
          confirm="Encerrar"
          onConfirm={() => void actions.closeSession(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    case 'edit-service':
      return <ServiceDialog id={dialog.id} />
    case 'remove-service': {
      const service = state.services?.find(({ id }) => id === dialog.id)
      if (!service) return null
      const { id, name } = service
      const isOn = state.starting.includes(id) || sessionOf(state.sessions, id)?.status === 'running'
      const environments = environmentsWith(state, [service])
      const notes = [
        isOn ? 'O serviço está rodando e será parado antes.' : '',
        environments.length > 0 ? leavesLabel(environments) : ''
      ].filter(Boolean)
      return (
        <ConfirmDialog
          message={`Excluir ${name}? ${notes.join(' ')}`}
          confirm={isOn ? 'Parar e excluir' : 'Excluir'}
          onConfirm={() => void actions.removeService(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    case 'environment':
      return <EnvironmentDialog id={dialog.id} />
    case 'remove-environment': {
      const name = state.environments?.find(({ id }) => id === dialog.id)?.name
      return (
        <ConfirmDialog
          message={`Excluir o ambiente ${name}? Os serviços e os contêineres dele ficam, e o que está rodando continua rodando.`}
          confirm="Excluir"
          onConfirm={() => void actions.removeEnvironment(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    case 'remove-item': {
      const environment = state.environments?.find(({ id }) => id === dialog.id)
      const views = environment ? viewsOf(state, environment) : []
      const item = views.find(({ key }) => key === dialog.key)
      if (!environment || !item) return null
      const waiting = environment.items.flatMap(({ key, needs }) =>
        needs.includes(dialog.key) ? views.filter((view) => view.key === key).map(({ name }) => name) : []
      )
      return (
        <ConfirmDialog
          message={removeItemQuestion(environment.name, item, waiting)}
          confirm="Remover"
          onConfirm={() => void actions.removeItem(dialog.id, dialog.key)}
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
      const services = servicesOf(state.services, dialog.id)
      const environments = environmentsWith(state, services)
      const lost = [
        state.sessions.some(({ projectId }) => projectId === dialog.id) ? 'As sessões encerradas saem da lista.' : '',
        services.length > 0 ? 'Os serviços cadastrados nele são excluídos.' : '',
        environments.length > 0 ? leavesLabel(environments, true) : ''
      ].filter(Boolean)
      return (
        <ConfirmDialog
          message={`Remover ${name}? ${lost.join(' ')} A pasta continua no disco.`}
          confirm="Remover"
          onConfirm={() => void actions.removeProject(dialog.id)}
          onCancel={actions.dismissDialog}
        />
      )
    }
    case 'request':
      return <RequestDialog request={dialog.request} changed={dialog.changed} />
    case 'adopt':
      return <AdoptDialog key={dialog.server.id} server={dialog.server} />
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
