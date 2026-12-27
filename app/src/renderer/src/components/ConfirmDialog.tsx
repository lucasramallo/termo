import { useId } from 'react'
import { Modal } from './Modal'

interface Props {
  message: string
  confirm: string
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({ message, confirm, onConfirm, onCancel }: Props) {
  const id = useId()
  return (
    <Modal className="confirm" labelledBy={id} onDismiss={onCancel}>
      <p id={id}>{message}</p>
      <div className="dialog-buttons">
        <button className="primary" onClick={onConfirm}>
          {confirm}
        </button>
        <button className="quiet" data-autofocus onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </Modal>
  )
}
