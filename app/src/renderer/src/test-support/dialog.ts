// jsdom has <dialog>, but not its modal methods.

const prototype = HTMLDialogElement.prototype
if (!('showModal' in prototype)) {
  Object.assign(prototype, {
    showModal(this: HTMLDialogElement) {
      const before = document.activeElement
      this.open = true
      this.addEventListener('close', () => before instanceof HTMLElement && before.focus(), { once: true })
      this.addEventListener('keydown', cancelOnEscape)
    },
    close(this: HTMLDialogElement) {
      this.open = false
      this.removeEventListener('keydown', cancelOnEscape)
      this.dispatchEvent(new Event('close'))
    }
  })
}

function cancelOnEscape(this: HTMLDialogElement, event: KeyboardEvent): void {
  if (event.key === 'Escape') this.dispatchEvent(new Event('cancel', { cancelable: true }))
}
