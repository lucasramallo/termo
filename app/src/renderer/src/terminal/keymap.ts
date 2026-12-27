// Which keys are of Termo. Everything else goes to the program in the terminal.

import type { Platform } from '../../../shared/api'

export type Action =
  | { type: 'copy' | 'paste' | 'new-session' | 'hide-pane' | 'toggle-maximized' | 'search' | 'next-waiting' }
  /** `position` goes from 1 to 4. */
  | { type: 'focus-pane'; position: number }
  /** A line break, for the agents that take Enter as sending. */
  | { type: 'newline' }
  /** Nothing to do, but not for the program either. */
  | { type: 'none' }

export type KeyInput = Pick<
  KeyboardEvent,
  'code' | 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing' | 'getModifierState'
>

const letterActions: Partial<Record<string, Action>> = {
  c: { type: 'copy' },
  v: { type: 'paste' },
  t: { type: 'new-session' },
  w: { type: 'hide-pane' },
  m: { type: 'toggle-maximized' },
  k: { type: 'search' },
  j: { type: 'next-waiting' }
}

/** The letter typed or, if the layout has no Latin letters, the one in that place on a US keyboard. */
function letterOf({ code, key }: KeyInput): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase()
  return /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ?? ''
}

export function keymap(event: KeyInput, platform: Platform, hasSelection: boolean): Action | null {
  // AltGr types characters, and Windows reports it as Ctrl+Alt.
  if (event.isComposing || event.getModifierState('AltGraph')) return null
  const held = [event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.metaKey && 'meta']
    .filter(Boolean)
    .join('+')
  const mac = platform === 'darwin'

  if (held === 'shift' && event.key === 'Enter') return { type: 'newline' }
  if (held === (mac ? 'meta' : 'alt')) {
    // By place: some layouts only type digits with Shift.
    const digit = /^Digit([1-4])$/.exec(event.code)?.[1]
    if (digit) return { type: 'focus-pane', position: Number(digit) }
  }
  if (held === (mac ? 'meta' : 'ctrl+shift')) {
    const action = letterActions[letterOf(event)]
    if (action) return action.type === 'copy' && !hasSelection ? { type: 'none' } : action
  }
  return null
}
