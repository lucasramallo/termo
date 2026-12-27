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

describe('keymap', () => {
  describe.each<Platform>(['linux', 'win32'])('on %s', (platform) => {
    const on = (input: KeyInput, hasSelection = true) => keymap(input, platform, hasSelection)

    it.each(letters)('takes Ctrl+Shift+%s', (letter, action) => {
      expect(on(press(`Key${letter}`, letter, 'ctrl', 'shift'))).toEqual(action)
      // With Caps Lock.
      expect(on(press(`Key${letter}`, letter.toLowerCase(), 'ctrl', 'shift'))).toEqual(action)
    })

    it.each([1, 2, 3, 4])('takes Alt+%i', (position) => {
      expect(on(press(`Digit${position}`, String(position), 'alt'))).toEqual({ type: 'focus-pane', position })
    })

    it('leaves to the program what is not a shortcut', () => {
      for (const input of [
        press('KeyC', 'c', 'ctrl'),
        press('KeyW', 'w', 'ctrl'),
        press('KeyR', 'r', 'ctrl'),
        // They cut to the end of the line and break it.
        press('KeyK', 'k', 'ctrl'),
        press('KeyJ', 'j', 'ctrl'),
        press('KeyV', 'v', 'ctrl'),
        press('KeyB', 'b', 'alt'),
        press('KeyR', 'R', 'ctrl', 'shift'),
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

    it('leaves to the program what is not a shortcut', () => {
      for (const input of [
        press('KeyC', 'c', 'ctrl'),
        press('KeyW', 'w', 'ctrl'),
        press('KeyR', 'r', 'ctrl'),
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

    it('leaves alone what an input method is composing', () => {
      expect(keymap({ ...press('Enter', 'Enter', 'shift'), isComposing: true }, platform, false)).toBeNull()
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

    it('goes by the place of the key if it types no Latin letter', () => {
      expect(keymap(press('KeyT', 'Е', 'ctrl', 'shift'), 'linux', false)).toEqual({ type: 'new-session' })
    })

    it('goes by the place of the digits, which may need Shift', () => {
      expect(keymap(press('Digit2', 'é', 'alt'), 'linux', false)).toEqual({ type: 'focus-pane', position: 2 })
    })
  })
})
