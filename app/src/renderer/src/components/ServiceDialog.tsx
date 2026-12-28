import { useId, useState } from 'react'
import { nameFromCommand, sessionOf } from '../state/services'
import { useStore } from '../state/store'
import { Modal } from './Modal'
import { intoSight, ServiceFields, type TypedService } from './ServiceFields'

/** Changes what a service is. */
export function ServiceDialog({ id }: { id: string }) {
  const { state, actions } = useStore()
  const service = state.services?.find((service) => service.id === id)
  const titleId = useId()
  const problemId = useId()
  // Only what the person changed: the rest goes on as in the engine.
  const [typed, setTyped] = useState<Partial<TypedService>>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  if (!service) return null
  const place = { folder: service.folder ?? '', port: String(service.port ?? '') }
  const { name, command, folder, port } = { ...service, ...place, ...typed }
  const runs = sessionOf(state.sessions, id)?.status === 'running'

  const save = async () => {
    if (saving) return
    setSaving(true)
    // What is wrong is told again, and seen, even if it is the same.
    setProblem(null)
    setProblem(await actions.updateService(id, name.trim() || nameFromCommand(command), command, { folder, port }))
    setSaving(false)
  }
  return (
    <Modal className="service-dialog" labelledBy={titleId} onDismiss={actions.dismissDialog}>
      <form
        onKeyDown={(event) => {
          // The key that opened the dialog may still be held down.
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <h2 id={titleId}>Editar serviço</h2>
        <ServiceFields
          name={name}
          command={command}
          folder={folder}
          port={port}
          autoFocus="name"
          problemId={problem === null ? undefined : problemId}
          onChange={(change) => setTyped({ ...typed, ...change })}
        />
        {runs && (
          <p className="service-note">
            {state.knowsPlaces ? 'Comando e pasta novos valem' : 'Um comando novo vale'} na próxima vez que o serviço iniciar.
          </p>
        )}
        {problem !== null && (
          <p ref={intoSight} id={problemId} className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-buttons">
          <button className="primary" type="submit" aria-disabled={saving || undefined}>
            Salvar
          </button>
          <button className="quiet" type="button" onClick={actions.dismissDialog}>
            Cancelar
          </button>
        </div>
      </form>
    </Modal>
  )
}
