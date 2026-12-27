import { useStore } from '../state/store'

export function ConnectionBanner() {
  const { state, actions } = useStore()
  if (state.phase !== 'lost') return null
  return (
    <div className="banner" role="alert">
      <p>O motor parou. As sessões abertas foram perdidas.</p>
      <button className="primary" disabled={state.restarting} onClick={() => void actions.restart()}>
        {state.restarting ? 'Reiniciando…' : 'Reiniciar motor'}
      </button>
    </div>
  )
}
