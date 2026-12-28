import { hintProps } from '../state/shortcuts'
import { currentPanes, currentProject, showsPanel, useStore, useStoreContext } from '../state/store'

export function TopBar() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const project = currentProject(state)
  if (!project) return null
  const shown = currentPanes(state).length
  const maximizeLabel = state.maximized ? 'Voltar à grade' : 'Focar em uma'
  const total = state.sessions.filter(({ projectId }) => projectId === project.id).length
  const panel = showsPanel(state)
  return (
    <header className="top-bar">
      <h1>{project.name}</h1>
      {state.phase === 'ready' && state.services !== null && (
        <div className="choices" role="group" aria-label="O que ver do projeto">
          <button
            aria-pressed={!panel}
            {...(panel && hintProps('Terminais', 'toggle-panel', platform))}
            onClick={actions.openTerminals}
          >
            Terminais
          </button>
          <button
            aria-pressed={panel}
            {...(!panel && hintProps('Painel', 'toggle-panel', platform))}
            onClick={actions.openPanel}
          >
            Painel
          </button>
        </div>
      )}
      <span className="path" title={project.path}>
        {project.path}
      </span>
      {!panel && total > 0 && (
        <span className="count">
          {shown} de {total} {total === 1 ? 'sessão' : 'sessões'} no painel
        </span>
      )}
      {!panel && shown > 1 && (
        <button
          className="quiet"
          {...hintProps(maximizeLabel, 'toggle-maximized', platform)}
          onClick={() => actions.toggleMaximized()}
        >
          {maximizeLabel}
        </button>
      )}
    </header>
  )
}
