import { useId, useState } from 'react'
import type { OpenKind } from '../../../shared/api'
import { folderHint, kindNames, kinds } from '../labels'
import { nameFromCommand } from '../state/services'
import { useStore } from '../state/store'
import { Modal } from './Modal'
import { Ribs } from './Ribs'
import { intoSight, ServiceFields } from './ServiceFields'

interface Props {
  projectId: string
  /** Starts with that kind chosen, and the focus in its command. */
  service: boolean
}

export function NewSessionDialog({ projectId: initialProject, service }: Props) {
  const { state, actions } = useStore()
  const { projects } = state
  const [kind, setKind] = useState<OpenKind | 'service'>(service ? 'service' : 'claude')
  const [projectId, setProjectId] = useState(initialProject)
  const [fields, setFields] = useState({ name: '', command: '', folder: '', port: '' })
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const titleId = useId()
  const problemId = useId()
  const project = projects.find(({ id }) => id === projectId) ?? projects[0]
  if (!project) return null
  const options: (OpenKind | 'service')[] = state.services === null ? kinds : [...kinds, 'service']

  const addService = async () => {
    if (saving) return
    setSaving(true)
    const { name, command, folder, port } = fields
    const typed = { folder, port }
    // What is wrong is told again, and seen, even if it is the same.
    setProblem(null)
    setProblem(await actions.addService(project.id, name.trim() || nameFromCommand(command), command, typed))
    setSaving(false)
  }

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
          if (kind === 'service') void addService()
          else void actions.createSession(project.id, kind)
        }}
      >
        <h2 id={titleId}>Nova sessão</h2>
        <fieldset className="kinds">
          <legend className="visually-hidden">Tipo</legend>
          {options.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name="kind"
                value={option}
                checked={kind === option}
                data-autofocus={(!service && kind === option) || undefined}
                onChange={() => {
                  setKind(option)
                  setProblem(null)
                }}
              />
              {kindNames[option]}
            </label>
          ))}
        </fieldset>
        {kind === 'service' && (
          <ServiceFields
            {...fields}
            autoFocus={service ? 'command' : undefined}
            problemId={problem === null ? undefined : problemId}
            onChange={(change) => setFields({ ...fields, ...change })}
          />
        )}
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
        {problem !== null && (
          <p ref={intoSight} id={problemId} className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-buttons">
          <button className="primary" type="submit" aria-disabled={saving || undefined}>
            {kind === 'service' ? 'Criar e iniciar' : 'Abrir sessão'}
          </button>
          <button className="quiet" type="button" onClick={actions.dismissDialog}>
            Cancelar
          </button>
        </div>
      </form>
    </Modal>
  )
}
