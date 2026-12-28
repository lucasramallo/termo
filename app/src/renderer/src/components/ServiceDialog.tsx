import { useId, useState } from 'react'
import { nameFromCommand, sessionOf } from '../state/services'
import { useStore } from '../state/store'
import { Modal } from './Modal'
import { ServiceFields } from './ServiceFields'

/** Changes the name and the command of a service. */
export function ServiceDialog({ id }: { id: string }) {
  const { state, actions } = useStore()
  const service = state.services?.find((service) => service.id === id)
  const titleId = useId()
  const problemId = useId()
  // Only what the person changed: the rest goes on as in the engine.
  const [typed, setTyped] = useState<{ name?: string; command?: string }>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  if (!service) return null
  const { name, command } = { ...service, ...typed }
  const runs = sessionOf(state.sessions, id)?.status === 'running'

  const save = async () => {
    if (saving) return
    setSaving(true)
    setProblem(await actions.updateService(id, name.trim() || nameFromCommand(command), command))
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
          autoFocus="name"
          problemId={problem === null ? undefined : problemId}
          onChange={(change) => setTyped({ ...typed, ...change })}
        />
        {runs && <p className="service-note">Um comando novo vale na próxima vez que o serviço iniciar.</p>}
        {problem !== null && (
          <p id={problemId} className="error" role="alert">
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
