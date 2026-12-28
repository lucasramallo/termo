import { hintProps } from '../state/shortcuts'
import { currentPanes, currentProject, useStore, useStoreContext } from '../state/store'

export function TopBar() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const project = currentProject(state)
  if (!project) return null
  const shown = currentPanes(state).length
  const maximizeLabel = state.maximized ? 'Voltar à grade' : 'Focar em uma'
  const total = state.sessions.filter(({ projectId }) => projectId === project.id).length
  return (
    <header className="top-bar">
      <h1>{project.name}</h1>
      <span className="path" title={project.path}>
        {project.path}
      </span>
      {total > 0 && (
        <span className="count">
          {shown} de {total} {total === 1 ? 'sessão' : 'sessões'} no painel
        </span>
      )}
      {shown > 1 && (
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
