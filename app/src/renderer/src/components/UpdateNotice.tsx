import { useStore } from '../state/store'

/** Only while there is something to update, or an update under way. */
export function UpdateNotice() {
  const { state, actions } = useStore()
  const { update, updating } = state
  if (!update.available && !updating) return null
  return (
    <div className="update-notice" role="group" aria-label="Atualização">
      <p>Nova versão instalada</p>
      {update.failure !== null && !updating && (
        <p className="update-failure" role="alert">
          {update.failure}
        </p>
      )}
      <button disabled={updating} onClick={() => void actions.update()}>
        {updating ? 'Atualizando…' : 'Reiniciar para atualizar'}
      </button>
    </div>
  )
}
