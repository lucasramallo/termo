import { useStore } from '../state/store'

export function ConnectionBanner() {
  const { state, actions } = useStore()
  if (state.phase !== 'lost') return null
  const { lostInUpdate, restarting } = state
  const [action, busy] = lostInUpdate ? ['Conectar de novo', 'Conectando…'] : ['Reiniciar motor', 'Reiniciando…']
  return (
    <div className="banner" role="alert">
      <p>
        {lostInUpdate
          ? 'O motor não respondeu depois da atualização. Se ele ainda estiver rodando, as sessões voltam ao conectar.'
          : 'O motor parou. As sessões abertas foram perdidas.'}
      </p>
      <button className="primary" disabled={restarting} onClick={() => void actions.restart()}>
        {restarting ? busy : action}
      </button>
    </div>
  )
}
