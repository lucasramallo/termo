import { useStore } from '../state/store'

/** Always on the page: screen readers only announce changes to what was there. */
export function Toast() {
  const { toast } = useStore().state
  return (
    <div className="toasts" role="status" aria-label="Avisos">
      {toast && (
        <div key={toast.id} className="toast">
          {toast.text}
        </div>
      )}
    </div>
  )
}
