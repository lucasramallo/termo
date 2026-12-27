import { useId, useState } from 'react'
import type { SessionKind } from '../../../shared/api'
import { folderHint, kindNames } from '../labels'
import { useStore } from '../state/store'
import { Modal } from './Modal'
import { Ribs } from './Ribs'

const kinds: SessionKind[] = ['claude', 'codex', 'shell']

export function NewSessionDialog({ projectId: initialProject }: { projectId: string }) {
  const { state, actions } = useStore()
  const { projects } = state
  const [kind, setKind] = useState<SessionKind>('claude')
  const [projectId, setProjectId] = useState(initialProject)
  const titleId = useId()
  const project = projects.find(({ id }) => id === projectId) ?? projects[0]
  if (!project) return null

  return (
    <Modal className="new-session" labelledBy={titleId} onDismiss={actions.dismissDialog}>
      <div className="new-session-project" style={{ color: project.color }}>
        <Ribs seed={projects.indexOf(project)} />
        <p className="project-title">{project.name}</p>
        <p className="project-path">{project.path}</p>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void actions.createSession(project.id, kind)
        }}
      >
        <h2 id={titleId}>Nova sessão</h2>
        <fieldset className="kinds">
          <legend className="visually-hidden">Tipo</legend>
          {kinds.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name="kind"
                value={option}
                checked={kind === option}
                data-autofocus={kind === option || undefined}
                onChange={() => setKind(option)}
              />
              {kindNames[option]}
            </label>
          ))}
        </fieldset>
        <label className="field">
          Projeto
          <select value={project.id} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((option) => {
              const hint = folderHint(option, projects)
              return (
                <option key={option.id} value={option.id}>
                  {hint === undefined ? option.name : `${option.name} (${hint})`}
                </option>
              )
            })}
          </select>
        </label>
        <div className="dialog-buttons">
          <button className="primary" type="submit">
            Abrir sessão
          </button>
          <button className="quiet" type="button" onClick={actions.dismissDialog}>
            Cancelar
          </button>
        </div>
      </form>
    </Modal>
  )
}
