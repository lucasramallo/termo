import type { ReactNode } from 'react'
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

export function App({ store }: { store: Store }) {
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

// Stands in for the terminal, which comes next.
function renderTerminal(session: Session): ReactNode {
  return (
    <p className="terminal-pending">
      {session.status === 'running'
        ? 'Sessão em andamento. O terminal ainda não aparece aqui.'
        : 'Sessão encerrada. O terminal ainda não aparece aqui.'}
    </p>
  )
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
