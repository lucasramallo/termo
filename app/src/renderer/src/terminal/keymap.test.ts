import { describe, expect, it } from 'vitest'
import type { Platform } from '../../../shared/api'
import { type Action, keymap, type KeyInput } from './keymap'

type Modifier = 'ctrl' | 'shift' | 'alt' | 'meta' | 'altgr'

/** A key as `KeyboardEvent` tells it. */
function press(code: string, key: string, ...held: Modifier[]): KeyInput {
  return {
    code,
    key,
    ctrlKey: held.includes('ctrl'),
    shiftKey: held.includes('shift'),
    altKey: held.includes('alt'),
    metaKey: held.includes('meta'),
    isComposing: false,
    getModifierState: (name) => name === 'AltGraph' && held.includes('altgr')
  }
}

const letters: [string, Action][] = [
  ['C', { type: 'copy' }],
  ['V', { type: 'paste' }],
  ['T', { type: 'new-session' }],
  ['W', { type: 'hide-pane' }],
  ['M', { type: 'toggle-maximized' }],
  ['K', { type: 'search' }],
  ['J', { type: 'next-waiting' }]
]

/** With Shift also on macOS. */
const shiftedLetters: [string, Action][] = [
  ['R', { type: 'rename-session' }],
  ['O', { type: 'last-session' }],
  ['A', { type: 'toggle-now' }],
  ['S', { type: 'areas' }],
  ['L', { type: 'toggle-panel' }],
  ['G', { type: 'toggle-monitor' }]
]

/** What the first digits type with Shift on ABNT2. */
const digits: [number, string, Action][] = [
  [1, '!', { type: 'create-session', kind: 'shell' }],
  [2, '@', { type: 'create-session', kind: 'claude' }],
  [3, '#', { type: 'create-session', kind: 'codex' }]
]

const arrows: [string, Action][] = [
  ['ArrowLeft', { type: 'focus-toward', direction: 'left' }],
  ['ArrowRight', { type: 'focus-toward', direction: 'right' }],
  ['ArrowUp', { type: 'focus-toward', direction: 'up' }],
  ['ArrowDown', { type: 'focus-toward', direction: 'down' }]
]

describe('keymap', () => {
  describe.each<Platform>(['linux', 'win32'])('on %s', (platform) => {
    const on = (input: KeyInput, hasSelection = true) => keymap(input, platform, hasSelection)

    it.each([...letters, ...shiftedLetters, ['Q', { type: 'close-session' }] as [string, Action]])('takes Ctrl+Shift+%s', (letter, action) => {
      expect(on(press(`Key${letter}`, letter, 'ctrl', 'shift'))).toEqual(action)
      // With Caps Lock.
      expect(on(press(`Key${letter}`, letter.toLowerCase(), 'ctrl', 'shift'))).toEqual(action)
    })

    it.each([1, 2, 3, 4])('takes Alt+%i', (position) => {
      expect(on(press(`Digit${position}`, String(position), 'alt'))).toEqual({ type: 'focus-pane', position })
    })

    it('takes the digits, the comma, the arrows and the pages with Ctrl+Shift', () => {
      for (const [digit, key, action] of digits) {
        expect(on(press(`Digit${digit}`, key, 'ctrl', 'shift'))).toEqual(action)
      }
      expect(on(press('Comma', '<', 'ctrl', 'shift'))).toEqual({ type: 'settings' })
      for (const [key, action] of arrows) expect(on(press(key, key, 'ctrl', 'shift'))).toEqual(action)
      expect(on(press('PageUp', 'PageUp', 'ctrl', 'shift'))).toEqual({ type: 'cycle-project', step: -1 })
      expect(on(press('PageDown', 'PageDown', 'ctrl', 'shift'))).toEqual({ type: 'cycle-project', step: 1 })
    })

    it('leaves to the program what is not a shortcut', () => {
      for (const input of [
        press('KeyC', 'c', 'ctrl'),
        press('KeyW', 'w', 'ctrl'),
        press('KeyR', 'r', 'ctrl'),
        press('KeyQ', 'q', 'ctrl'),
        press('KeyO', 'o', 'ctrl'),
        press('KeyA', 'a', 'ctrl'),
        press('KeyS', 's', 'ctrl'),
        // With Caps Lock.
        press('KeyQ', 'Q', 'ctrl'),
        press('KeyA', 'A', 'ctrl'),
        press('Comma', ',', 'ctrl'),
        press('Slash', '/', 'ctrl'),
        press('ArrowLeft', 'ArrowLeft', 'ctrl'),
        press('ArrowLeft', 'ArrowLeft', 'shift'),
        press('ArrowLeft', 'ArrowLeft', 'alt'),
        press('PageUp', 'PageUp'),
        press('PageUp', 'PageUp', 'ctrl'),
        press('PageUp', 'PageUp', 'shift'),
        press('Tab', 'Tab'),
        press('Tab', 'Tab', 'shift'),
        press('Tab', 'Tab', 'ctrl', 'alt'),
        // They cut to the end of the line and break it.
        press('KeyK', 'k', 'ctrl'),
        press('KeyJ', 'j', 'ctrl'),
        press('KeyV', 'v', 'ctrl'),
        // Clears the screen.
        press('KeyL', 'l', 'ctrl'),
        // Opens an editor.
        press('KeyG', 'g', 'ctrl'),
        press('KeyB', 'b', 'alt'),
        // Undoes the edit in Claude Code.
        press('Minus', '_', 'ctrl', 'shift'),
        press('KeyE', 'E', 'ctrl', 'shift'),
        press('KeyU', 'U', 'ctrl', 'shift'),
        press('Digit4', '$', 'ctrl', 'shift'),
        press('KeyC', 'C', 'shift'),
        press('KeyC', 'C', 'ctrl', 'shift', 'alt'),
        press('KeyC', 'c', 'meta'),
        press('Digit5', '5', 'alt'),
        press('Digit1', '!', 'alt', 'shift'),
        press('Digit1', '1', 'ctrl'),
        press('Enter', 'Enter'),
        press('Enter', 'Enter', 'ctrl', 'shift')
      ]) {
        expect(on(input), `${input.key} ${input.code}`).toBeNull()
      }
    })
  })

  describe('on darwin', () => {
    const on = (input: KeyInput, hasSelection = true) => keymap(input, 'darwin', hasSelection)

    it.each(letters)('takes Cmd+%s', (letter, action) => {
      expect(on(press(`Key${letter}`, letter.toLowerCase(), 'meta'))).toEqual(action)
    })

    it.each([1, 2, 3, 4])('takes Cmd+%i', (position) => {
      expect(on(press(`Digit${position}`, String(position), 'meta'))).toEqual({ type: 'focus-pane', position })
    })

    it.each([...shiftedLetters, ['W', { type: 'close-session' }] as [string, Action]])(
      'takes Cmd+Shift+%s',
      (letter, action) => {
        expect(on(press(`Key${letter}`, letter, 'meta', 'shift'))).toEqual(action)
        // With Caps Lock, or as macOS tells it.
        expect(on(press(`Key${letter}`, letter.toLowerCase(), 'meta', 'shift'))).toEqual(action)
      }
    )

    it('takes the digits and the arrows with Cmd+Option, whatever Option types', () => {
      for (const [index, key] of ['¡', '™', '£'].entries()) {
        expect(on(press(`Digit${index + 1}`, key, 'meta', 'alt'))).toEqual(digits[index]![2])
      }
      for (const [key, action] of arrows) expect(on(press(key, key, 'meta', 'alt'))).toEqual(action)
    })

    it('takes Cmd+comma, and Cmd+Shift with up and down', () => {
      expect(on(press('Comma', ',', 'meta'))).toEqual({ type: 'settings' })
      expect(on(press('ArrowUp', 'ArrowUp', 'meta', 'shift'))).toEqual({ type: 'cycle-project', step: -1 })
      expect(on(press('ArrowDown', 'ArrowDown', 'meta', 'shift'))).toEqual({ type: 'cycle-project', step: 1 })
    })

    it('leaves to the program what is not a shortcut', () => {
      for (const input of [
        press('KeyC', 'c', 'ctrl'),
        press('KeyW', 'w', 'ctrl'),
        press('KeyR', 'r', 'ctrl'),
        press('KeyR', 'r', 'meta'),
        press('KeyO', 'o', 'meta'),
        press('KeyA', 'a', 'meta'),
        press('KeyQ', 'Q', 'meta', 'shift'),
        press('KeyQ', 'Q', 'ctrl', 'shift'),
        press('Digit1', '!', 'ctrl', 'shift'),
        press('Digit3', '#', 'meta', 'shift'),
        press('ArrowLeft', 'ArrowLeft', 'meta', 'shift'),
        press('ArrowLeft', 'ArrowLeft', 'ctrl', 'shift'),
        press('PageUp', 'PageUp', 'ctrl', 'shift'),
        press('Tab', 'Tab', 'meta'),
        // They cut to the end of the line and break it.
        press('KeyK', 'k', 'ctrl'),
        press('KeyJ', 'j', 'ctrl'),
        press('KeyB', 'b', 'alt'),
        press('KeyC', 'C', 'ctrl', 'shift'),
        press('KeyT', 'T', 'meta', 'shift'),
        press('KeyQ', 'q', 'meta'),
        press('Digit1', '1', 'alt')
      ]) {
        expect(on(input), `${input.key} ${input.code}`).toBeNull()
      }
    })
  })

  describe.each<Platform>(['linux', 'darwin'])('on any system, such as %s', (platform) => {
    it('takes Shift+Enter, from both Enter keys', () => {
      expect(keymap(press('Enter', 'Enter', 'shift'), platform, false)).toEqual({ type: 'newline' })
      expect(keymap(press('NumpadEnter', 'Enter', 'shift'), platform, false)).toEqual({ type: 'newline' })
    })

    it('copies nothing without a selection, and still keeps the keys', () => {
      const held: Modifier[] = platform === 'darwin' ? ['meta'] : ['ctrl', 'shift']
      expect(keymap(press('KeyC', 'c', ...held), platform, false)).toEqual({ type: 'none' })
    })

    it('takes Ctrl+Tab and Ctrl+Shift+Tab', () => {
      expect(keymap(press('Tab', 'Tab', 'ctrl'), platform, false)).toEqual({ type: 'cycle-session', step: 1 })
      expect(keymap(press('Tab', 'Tab', 'ctrl', 'shift'), platform, false)).toEqual({ type: 'cycle-session', step: -1 })
    })

    it('leaves alone what an input method is composing, or takes for itself', () => {
      expect(keymap({ ...press('Enter', 'Enter', 'shift'), isComposing: true }, platform, false)).toBeNull()
      const held: Modifier[] = platform === 'darwin' ? ['meta', 'alt'] : ['ctrl', 'shift']
      for (const code of ['Digit1', 'ArrowLeft', 'KeyQ', 'Comma']) {
        expect(keymap({ ...press(code, code, ...held), isComposing: true }, platform, false)).toBeNull()
        // The first key, before the composition starts.
        expect(keymap(press(code, 'Process', ...held), platform, false)).toBeNull()
      }
    })
  })

  describe('layouts', () => {
    it('leaves AltGr to the program: on ABNT2 it types ¹, ², ³ and £', () => {
      for (const [index, key] of ['¹', '²', '³', '£'].entries()) {
        expect(keymap(press(`Digit${index + 1}`, key, 'altgr'), 'linux', false)).toBeNull()
        // Windows says Ctrl and Alt are held too.
        expect(keymap(press(`Digit${index + 1}`, key, 'ctrl', 'alt', 'altgr'), 'win32', false)).toBeNull()
      }
      expect(keymap(press('KeyC', '₢', 'altgr'), 'linux', true)).toBeNull()
      expect(keymap(press('KeyC', 'C', 'ctrl', 'shift', 'altgr'), 'linux', true)).toBeNull()
      expect(keymap(press('Digit1', '¡', 'ctrl', 'shift', 'altgr'), 'linux', false)).toBeNull()
      expect(keymap(press('KeyQ', '/', 'ctrl', 'alt', 'shift', 'altgr'), 'win32', false)).toBeNull()
    })

    it('goes by what the key of the slash types, wherever it is', () => {
      const shortcuts = { type: 'shortcuts' }
      for (const [code, key] of [
        ['Slash', '?'],
        // On ABNT2.
        ['IntlRo', '?'],
        // On AZERTY, where by its place it would be an M.
        ['KeyM', '?'],
        // On QWERTZ.
        ['Digit7', '/'],
        ['NumpadDivide', '/']
      ] as const) {
        for (const platform of ['linux', 'win32'] as const) {
          expect(keymap(press(code, key, 'ctrl', 'shift'), platform, false), code).toEqual(shortcuts)
          expect(keymap(press(code, key, 'ctrl'), platform, false), code).toBeNull()
          expect(keymap(press(code, key, 'shift'), platform, false), code).toBeNull()
        }
      }
      expect(keymap(press('IntlRo', '/', 'meta'), 'darwin', false)).toEqual(shortcuts)
      expect(keymap(press('Digit7', '/', 'meta', 'shift'), 'darwin', false)).toEqual(shortcuts)
      expect(keymap(press('Slash', '?', 'meta', 'shift'), 'darwin', false)).toBeNull()
      expect(keymap(press('Slash', '/', 'ctrl'), 'darwin', false)).toBeNull()
      expect(keymap(press('Slash', '?', 'ctrl', 'shift'), 'darwin', false)).toBeNull()
      // On ABNT2 the place it has on a US keyboard types another character.
      expect(keymap(press('Slash', ':', 'ctrl', 'shift'), 'linux', false)).toBeNull()
      expect(keymap(press('Slash', ';', 'meta'), 'darwin', false)).toBeNull()
      expect(keymap(press('KeyW', '?', 'ctrl', 'shift', 'altgr'), 'linux', false)).toBeNull()
    })

    it('leaves dead keys to the program', () => {
      expect(keymap(press('BracketLeft', 'Dead', 'shift'), 'linux', false)).toBeNull()
      expect(keymap(press('Quote', 'Dead', 'alt'), 'linux', false)).toBeNull()
    })

    it('goes by the letter that is typed, wherever it is', () => {
      // On AZERTY the key of Z types W, and the other way around.
      expect(keymap(press('KeyZ', 'W', 'ctrl', 'shift'), 'linux', false)).toEqual({ type: 'hide-pane' })
      expect(keymap(press('KeyW', 'Z', 'ctrl', 'shift'), 'linux', false)).toBeNull()
    })

    it('goes by the place of the key if it types a letter that is not Latin', () => {
      for (const [code, key, type] of [
        // Cyrillic, Greek, Hebrew, Arabic, with two letters in one key, and Thai.
        ['KeyT', 'Е', 'new-session'],
        ['KeyQ', 'Й', 'close-session'],
        ['KeyR', 'Ρ', 'rename-session'],
        ['KeyK', 'ל', 'search'],
        ['KeyT', 'لإ', 'new-session'],
        ['KeyA', 'ฤ', 'toggle-now'],
        // The sign of a vowel.
        ['KeyQ', '\u064e', 'close-session']
      ] as const) {
        expect(keymap(press(code, key, 'ctrl', 'shift'), 'linux', false), key).toEqual({ type })
      }
      expect(keymap(press('KeyW', 'ц', 'meta'), 'darwin', false)).toEqual({ type: 'hide-pane' })
      expect(keymap(press('KeyW', 'Ц', 'meta', 'shift'), 'darwin', false)).toEqual({ type: 'close-session' })
    })

    it('does not go by the place of a key that types something else', () => {
      const on = (code: string, key: string) => keymap(press(code, key, 'ctrl', 'shift'), 'linux', false)
      // On Dvorak the quote is in the place of Q, and the comma in that of W.
      for (const [code, key] of [
        ['KeyQ', '"'],
        ['KeyW', '<'],
        ['KeyE', '>'],
        ['KeyQ', 'Dead'],
        ['KeyQ', 'Unidentified'],
        ['KeyS', 'ß'],
        ['KeyM', 'µ']
      ] as const) {
        expect(on(code, key), key).toBeNull()
      }
      // The comma goes by its place, but a letter that is a shortcut comes first.
      expect(on('Comma', 'W')).toEqual({ type: 'hide-pane' })
      expect(on('Comma', ';')).toEqual({ type: 'settings' })
      const onMac = (code: string, key: string, ...held: Modifier[]) => keymap(press(code, key, 'meta', ...held), 'darwin', false)
      expect(onMac('KeyW', ',')).toBeNull()
      expect(onMac('KeyM', ',')).toBeNull()
      expect(onMac('KeyW', '<', 'shift')).toBeNull()
      // With Option.
      for (const [code, key] of [['KeyM', 'µ'], ['KeyW', '∑'], ['KeyE', 'Dead']] as const) {
        expect(onMac(code, key, 'alt'), key).toBeNull()
      }
    })

    it('goes by the place of the digits, which may need Shift', () => {
      expect(keymap(press('Digit2', 'é', 'alt'), 'linux', false)).toEqual({ type: 'focus-pane', position: 2 })
    })
  })
})
