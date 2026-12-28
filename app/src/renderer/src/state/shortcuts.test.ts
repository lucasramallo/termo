import { describe, expect, it } from 'vitest'
import type { Platform } from '../../../shared/api'
import { type Action, keymap, type KeyInput } from '../terminal/keymap'
import { ariaKeysOf, findShortcuts, keyGroupsOf, keysOf, shortcuts } from './shortcuts'

const platforms: Platform[] = ['linux', 'win32', 'darwin']
const combinationsOf = (keys: { other: string[]; mac: string[] }, platform: Platform) =>
  platform === 'darwin' ? keys.mac : keys.other

/** The name in the list of each key that is not a letter: its `code`, `key`, and `key` with Shift on ABNT2. */
const named: Record<string, [string, string, string?]> = {
  ',': ['Comma', ',', '<'],
  '.': ['Period', '.', '>'],
  ';': ['Slash', ';', ':'],
  '/': ['IntlRo', '/', '?'],
  '-': ['Minus', '-', '_'],
  '=': ['Equal', '=', '+'],
  '´': ['BracketLeft', 'Dead'],
  '←': ['ArrowLeft', 'ArrowLeft'],
  '→': ['ArrowRight', 'ArrowRight'],
  '↑': ['ArrowUp', 'ArrowUp'],
  '↓': ['ArrowDown', 'ArrowDown'],
  Space: ['Space', ' ']
}
for (const key of ['PageUp', 'PageDown', 'Home', 'End', 'Insert', 'Delete', 'Backspace', 'Tab', 'Enter', 'Escape']) {
  named[key] = [key, key]
}
for (let n = 1; n <= 12; n += 1) named[`F${n}`] = [`F${n}`, `F${n}`]
for (const [digit, shifted] of [...')!@#$%¨&*('].entries()) named[digit] = [`Digit${digit}`, String(digit), shifted]
for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') named[letter] = [`Key${letter}`, letter.toLowerCase(), letter]

/** The event of a combination as the list writes it. */
function press(combination: string): KeyInput {
  const held = combination.split('+')
  const [code, key, shifted = key] = named[held.pop()!]!
  return {
    code,
    key: held.includes('Shift') ? shifted : key,
    ctrlKey: held.includes('Ctrl'),
    shiftKey: held.includes('Shift'),
    altKey: held.includes('Alt') || held.includes('Option'),
    metaKey: held.includes('Cmd'),
    isComposing: false,
    getModifierState: () => false
  }
}

/** All that each item does, for the ones whose action says more than its type. */
const details: Record<string, Action[]> = {
  'new-shell': [{ type: 'create-session', kind: 'shell' }],
  'new-claude': [{ type: 'create-session', kind: 'claude' }],
  'new-codex': [{ type: 'create-session', kind: 'codex' }],
  'next-session': [{ type: 'cycle-session', step: 1 }],
  'previous-session': [{ type: 'cycle-session', step: -1 }],
  'previous-project': [{ type: 'cycle-project', step: -1 }],
  'next-project': [{ type: 'cycle-project', step: 1 }],
  'toggle-panel': [{ type: 'toggle-panel' }],
  'toggle-monitor': [{ type: 'toggle-monitor' }],
  'focus-toward': (['left', 'up', 'down', 'right'] as const).map((direction) => ({ type: 'focus-toward', direction })),
  'focus-pane': [1, 2, 3, 4].map((position) => ({ type: 'focus-pane', position }))
}

/** With the modifiers always in the same order. */
const sorted = (combination: string) => {
  const held = combination.split('+')
  const key = held.pop()!
  return [...held.sort(), key].join('+')
}

describe('the list of shortcuts', () => {
  it('has each id and each label once', () => {
    expect(new Set(shortcuts.map(({ id }) => id)).size).toBe(shortcuts.length)
    expect(new Set(shortcuts.map(({ label }) => label)).size).toBe(shortcuts.length)
  })

  describe.each(platforms)('on %s', (platform) => {
    const byKeymap = shortcuts.filter(({ action }) => action !== undefined)

    it.each(byKeymap)('says what the keys do: $id', ({ id, action, keys }) => {
      const done = combinationsOf(keys, platform).map((combination) => keymap(press(combination), platform, true))
      expect(done.length).toBeGreaterThan(0)
      expect(done).toEqual(details[id] ?? [{ type: action }])
    })

    it('has all that the keys do', () => {
      const modifiers = platform === 'darwin' ? ['Alt', 'Cmd', 'Ctrl', 'Shift'] : ['Alt', 'Ctrl', 'Meta', 'Shift']
      const taken: string[] = []
      for (let mask = 0; mask < 16; mask += 1) {
        const held = modifiers.filter((_, bit) => mask & (1 << bit))
        for (const key of Object.keys(named)) {
          const input = { ...press([...held, key].join('+')), metaKey: held.includes('Cmd') || held.includes('Meta') }
          const action = keymap(input, platform, true)
          const combination = [...held, key].join('+').replace('Alt', platform === 'darwin' ? 'Option' : 'Alt')
          if (action) taken.push(`${sorted(combination)} ${action.type}`)
        }
      }
      const listed = byKeymap.flatMap(({ action, keys }) =>
        combinationsOf(keys, platform).map((combination) => `${sorted(combination)} ${action}`)
      )
      expect(taken.sort()).toEqual(listed.sort())
    })

    it('uses each combination once', () => {
      const all = shortcuts.flatMap(({ keys }) => combinationsOf(keys, platform).map(sorted))
      expect(new Set(all).size).toBe(all.length)
    })
  })

  it('gives the keys as a person reads them', () => {
    expect([keysOf('search', 'linux'), keysOf('search', 'darwin')]).toEqual(['Ctrl+Shift+K', 'Cmd+K'])
    expect(keysOf('new-claude', 'win32')).toBe('Ctrl+Shift+2')
    expect(keysOf('open-link', 'darwin')).toBe('Cmd+clique')
    expect(keysOf('focus-pane', 'linux')).toBe('Alt+1, Alt+2, Alt+3, Alt+4')
  })

  it('gives them as `aria-keyshortcuts` takes them', () => {
    expect([ariaKeysOf('search', 'linux'), ariaKeysOf('search', 'darwin')]).toEqual(['Control+Shift+K', 'Meta+K'])
    expect(ariaKeysOf('new-shell', 'darwin')).toBe('Meta+Alt+1')
    expect(ariaKeysOf('focus-toward', 'linux')).toBe(
      'Control+Shift+ArrowLeft Control+Shift+ArrowUp Control+Shift+ArrowDown Control+Shift+ArrowRight'
    )
    expect(ariaKeysOf('settings', 'linux')).toBe('Control+Shift+,')
  })

  it('gives them key by key, with the modifiers that repeat only once', () => {
    expect(keyGroupsOf('search', 'linux')).toEqual([['Ctrl', 'Shift', 'K']])
    expect(keyGroupsOf('rename-selected', 'linux')).toEqual([['F2']])
    expect(keyGroupsOf('focus-toward', 'win32')).toEqual([['Ctrl', 'Shift', '←', '↑', '↓', '→']])
    expect(keyGroupsOf('focus-toward', 'darwin')).toEqual([['Cmd', 'Option', '←', '↑', '↓', '→']])
    expect(keyGroupsOf('focus-pane', 'linux')).toEqual([['Alt', '1', '2', '3', '4']])
    expect(keyGroupsOf('settings', 'linux')).toEqual([['Ctrl', 'Shift', ',']])
  })
})

describe('finding shortcuts', () => {
  const found = (query: string, platform: Platform = 'linux') => findShortcuts(query, platform).map(({ id }) => id)

  it('has all of them without a text, in the order of the list', () => {
    for (const query of ['', '  ', '+']) expect(found(query)).toEqual(shortcuts.map(({ id }) => id))
  })

  it('goes by the name, without accents or case, from the start of its words', () => {
    expect(found('ULTIMA sessao')).toEqual(['last-session'])
    expect(found('área nenhuma')).toEqual([])
    expect(found('configurações')).toEqual(['settings'])
    expect(found('sessão renomear')).toEqual(['rename-session', 'rename-selected'])
    // And not what has `voltar` in its name.
    expect(found('alt')).toEqual(['focus-pane', 'toggle-panel'])
  })

  it.each(['ctrl+shift+t', 'Ctrl Shift T', 'ctrl + shift + t', 'shift+ctrl+t', 'control shift t'])(
    'goes by the keys: %s',
    (query) => expect(found(query)).toEqual(['new-session'])
  )

  it('goes by a key that is still being typed, if none is that one', () => {
    expect(found('ctrl+shift+ta')).toEqual(['previous-session'])
    expect(found('ctrl+shift+p')).toEqual(['previous-project', 'next-project'])
    expect(found('page up')).toEqual(['previous-project'])
  })

  it.each([
    ['setas', 'focus-toward'],
    ['ctrl+seta', 'focus-toward'],
    ['←', 'focus-toward'],
    ['ctrl+shift+/', 'shortcuts'],
    ['ctrl+shift+?', 'shortcuts'],
    ['barra', 'shortcuts'],
    ['vírgula', 'settings'],
    ['ctrl+shift+,', 'settings'],
    ['f2', 'rename-selected'],
    ['shift enter', 'newline'],
    ['ctrl clique', 'open-link'],
    ['ctrl+shift+2', 'new-claude']
  ])('knows the names of the keys: %s', (query, id) => expect(found(query)).toEqual([id]))

  it('looks only in the ones it is given', () => {
    const some = shortcuts.filter(({ id }) => id !== 'areas')
    // Without the one with S, it is still being typed.
    expect(findShortcuts('s', 'linux', some).length).toBeGreaterThan(1)
    expect(findShortcuts('ctrl+shift+s', 'linux', shortcuts).map(({ id }) => id)).toEqual(['areas'])
    expect(findShortcuts('trocar de area', 'linux', some)).toEqual([])
  })

  it('goes only by the keys of the system', () => {
    expect(found('cmd')).toEqual([])
    expect(found('cmd+k', 'darwin')).toEqual(['search'])
    expect(found('ctrl+shift+k', 'darwin')).toEqual([])
    expect(found('cmd+setas', 'darwin')).toEqual(['focus-toward', 'previous-project', 'next-project'])
  })
})
