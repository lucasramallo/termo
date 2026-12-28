// Which keys are of Termo. Everything else goes to the program in the terminal.

import type { OpenKind, Platform } from '../../../shared/api'
import type { Direction } from '../state/panes'

export type Action =
  | { type: 'copy' | 'paste' | 'new-session' | 'hide-pane' | 'toggle-maximized' | 'search' | 'next-waiting' }
  | { type: 'close-session' | 'rename-session' | 'last-session' | 'toggle-now' | 'settings' | 'shortcuts' | 'areas' }
  | { type: 'toggle-panel' | 'toggle-monitor' }
  | { type: 'create-session'; kind: OpenKind }
  /** To the next one, or to the one before. */
  | { type: 'cycle-session' | 'cycle-project'; step: 1 | -1 }
  | { type: 'focus-toward'; direction: Direction }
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

type Actions = Partial<Record<string, Action>>

/** With Ctrl+Shift, or Cmd on macOS. */
const letterActions: Actions = {
  c: { type: 'copy' },
  v: { type: 'paste' },
  t: { type: 'new-session' },
  w: { type: 'hide-pane' },
  m: { type: 'toggle-maximized' },
  k: { type: 'search' },
  j: { type: 'next-waiting' }
}

/** With Shift on macOS too, where Cmd alone already means something else. */
const shiftedActions: Actions = {
  r: { type: 'rename-session' },
  o: { type: 'last-session' },
  a: { type: 'toggle-now' },
  s: { type: 'areas' },
  l: { type: 'toggle-panel' },
  g: { type: 'toggle-monitor' }
}

/** By place, as the comma: with Shift each layout types something else. */
const kindActions: Actions = {
  Digit1: { type: 'create-session', kind: 'shell' },
  Digit2: { type: 'create-session', kind: 'claude' },
  Digit3: { type: 'create-session', kind: 'codex' }
}
const paneActions: Actions = {
  Digit1: { type: 'focus-pane', position: 1 },
  Digit2: { type: 'focus-pane', position: 2 },
  Digit3: { type: 'focus-pane', position: 3 },
  Digit4: { type: 'focus-pane', position: 4 }
}
const commaActions: Actions = { Comma: { type: 'settings' } }

const arrowActions: Actions = {
  ArrowLeft: { type: 'focus-toward', direction: 'left' },
  ArrowRight: { type: 'focus-toward', direction: 'right' },
  ArrowUp: { type: 'focus-toward', direction: 'up' },
  ArrowDown: { type: 'focus-toward', direction: 'down' }
}

/**
 * The slash, by what is typed, as each layout has it in another place. It comes
 * first: on AZERTY `?` is in the place of M.
 */
const slash: Actions = { '/': { type: 'shortcuts' } }
const slashOrShifted: Actions = { ...slash, '?': { type: 'shortcuts' } }

/** What each combination of modifiers does, by the character typed, by its letter, by `code` and by `key`. */
interface Keys {
  characters?: Actions
  letters?: Actions
  codes?: Actions
  keys?: Actions
}

const next: Keys = { keys: { Tab: { type: 'cycle-session', step: 1 } } }
const previous: Keys = { keys: { Tab: { type: 'cycle-session', step: -1 } } }

const otherKeys: Partial<Record<string, Keys>> = {
  ctrl: next,
  alt: { codes: paneActions },
  'ctrl+shift': {
    characters: slashOrShifted,
    letters: { ...letterActions, ...shiftedActions, q: { type: 'close-session' } },
    codes: { ...kindActions, ...commaActions },
    keys: {
      ...previous.keys,
      ...arrowActions,
      PageUp: { type: 'cycle-project', step: -1 },
      PageDown: { type: 'cycle-project', step: 1 }
    }
  }
}

const macKeys: Partial<Record<string, Keys>> = {
  ctrl: next,
  'ctrl+shift': previous,
  meta: { characters: slash, letters: letterActions, codes: { ...paneActions, ...commaActions } },
  'shift+meta': {
    // Where the slash itself needs Shift, as on QWERTZ.
    characters: slash,
    letters: { ...shiftedActions, w: { type: 'close-session' } },
    keys: { ArrowUp: { type: 'cycle-project', step: -1 }, ArrowDown: { type: 'cycle-project', step: 1 } }
  },
  'alt+meta': { codes: kindActions, keys: arrowActions }
}

/**
 * The letter typed or, if it is of another script, the one in that place on a US
 * keyboard. Anything else, as the quote that Dvorak has in the place of Q, is no
 * letter. A key may type two of them, or the sign of a vowel, as in Arabic.
 */
function letterOf({ code, key }: KeyInput): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase()
  // The names of keys, such as `Dead`, are in Latin letters. The micro sign is of no script.
  if (!/^[\p{L}\p{M}]+$/u.test(key) || /[\p{Script=Latin}µ]/u.test(key)) return ''
  return /^Key([A-Z])$/.exec(code)?.[1]?.toLowerCase() ?? ''
}

export function keymap(event: KeyInput, platform: Platform, hasSelection: boolean): Action | null {
  // AltGr types characters, and Windows reports it as Ctrl+Alt.
  if (event.isComposing || event.getModifierState('AltGraph')) return null
  // An input method took the key, and only its `code` is known.
  if (event.key === 'Process') return null
  const held = [event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.metaKey && 'meta']
    .filter(Boolean)
    .join('+')
  if (held === 'shift' && event.key === 'Enter') return { type: 'newline' }
  const taken = (platform === 'darwin' ? macKeys : otherKeys)[held]
  const action =
    taken?.characters?.[event.key] ??
    taken?.letters?.[letterOf(event)] ??
    taken?.codes?.[event.code] ??
    taken?.keys?.[event.key]
  return action?.type === 'copy' && !hasSelection ? { type: 'none' } : (action ?? null)
}
