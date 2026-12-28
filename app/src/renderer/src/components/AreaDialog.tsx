import { useId, useRef, useState } from 'react'
import { folderHint } from '../labels'
import { useStore } from '../state/store'
import { ConfirmDialog } from './ConfirmDialog'
import { Modal } from './Modal'

interface Props {
  /** The one to edit, or null for a new one. */
  area: string | null
  /** Already marked in a new one. */
  projectId: string | null
}

/** Creates or edits an area: its name and its projects. */
export function AreaDialog({ area, projectId }: Props) {
  const { state, actions } = useStore()
  const { projects } = state
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  // Only what the person changed: the rest goes on as in the engine.
  const [typed, setTyped] = useState<string | null>(null)
  const name = typed ?? area ?? ''
  const [marks, setMarks] = useState<ReadonlyMap<string, boolean>>(new Map(projectId === null ? [] : [[projectId, true]]))
  const [problem, setProblem] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [saving, setSaving] = useState(false)

  const isMarked = (project: (typeof projects)[number]) =>
    marks.get(project.id) ?? (area !== null && project.area === area)

  /** One request at a time. What goes wrong is told here. */
  const send = async (request: () => Promise<string | null>) => {
    if (saving) return
    setSaving(true)
    setProblem(await request())
    setSaving(false)
  }

  if (deleting && area !== null) {
    return (
      <ConfirmDialog
        message={`Excluir a área ${area}? Os projetos continuam no Termo, sem área.`}
        confirm="Excluir"
        onConfirm={() => {
          setDeleting(false)
          void send(() => actions.deleteArea(area))
        }}
        onCancel={() => setDeleting(false)}
      />
    )
  }
  return (
    <Modal className="area-dialog" labelledBy={`${id}-title`} onDismiss={actions.dismissDialog}>
      <form
        onKeyDown={(event) => {
          // The key that opened the dialog may still be held down.
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          const members = projects.filter(isMarked).map((project) => project.id)
          void send(() => actions.saveArea({ name, previous: area ?? undefined, projects: members }))
          field.current?.focus()
        }}
      >
        <h2 id={`${id}-title`}>{area === null ? 'Nova área' : 'Editar área'}</h2>
        <label className="field">
          Nome
          <input
            ref={field}
            type="text"
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            aria-describedby={problem === null ? undefined : `${id}-problem`}
            value={name}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <fieldset className="area-projects">
          <legend>Projetos</legend>
          <div>
            {projects.map((project) => {
              const marked = isMarked(project)
              const hint = folderHint(project, projects)
              const other = project.area === area ? null : project.area
              return (
                <label key={project.id} title={project.path}>
                  <input
                    type="checkbox"
                    checked={marked}
                    onChange={(event) => setMarks(new Map(marks).set(project.id, event.target.checked))}
                  />
                  <span className="swatch" style={{ color: project.color }} />
                  <span className="name">{project.name}</span>
                  {hint !== undefined && <span className="hint">{hint}</span>}
                  {other != null && <span className="area-source">{marked ? `Sai de ${other}` : other}</span>}
                </label>
              )
            })}
          </div>
        </fieldset>
        {problem !== null && (
          <p id={`${id}-problem`} className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-buttons">
          <button className="primary" type="submit" aria-disabled={saving || undefined}>
            {area === null ? 'Criar área' : 'Salvar'}
          </button>
          <button className="quiet" type="button" onClick={actions.dismissDialog}>
            Cancelar
          </button>
          {area !== null && (
            <button
              className="quiet delete-area"
              type="button"
              aria-disabled={saving || undefined}
              onClick={() => {
                if (!saving) setDeleting(true)
              }}
            >
              Excluir área
            </button>
          )}
        </div>
      </form>
    </Modal>
  )
}
