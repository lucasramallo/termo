// All the shortcuts, for what tells the person about them. What the keys do is
// decided in `keymap.ts`, and the tests keep the two the same.

import type { Platform } from '../../../shared/api'
import type { Action } from '../terminal/keymap'
import { plain } from './search'

export type ShortcutGroup = 'sessions' | 'panes' | 'projects' | 'terminal' | 'general'

export interface Shortcut<Id extends string = ShortcutId> {
  id: Id
  group: ShortcutGroup
  label: string
  /** One entry for each combination, as the person reads it. */
  keys: { other: string[]; mac: string[] }
  /** Missing in what does not go through `keymap`. */
  action?: Action['type']
}

/** For the ids to have a type of their own. */
const list = <const Id extends string>(items: Shortcut<Id>[]): Shortcut<Id>[] => items

export const shortcuts = list([
  {
    id: 'new-session',
    group: 'sessions',
    label: 'Nova sessão',
    keys: { other: ['Ctrl+Shift+T'], mac: ['Cmd+T'] },
    action: 'new-session'
  },
  {
    id: 'new-shell',
    group: 'sessions',
    label: 'Abrir Terminal',
    keys: { other: ['Ctrl+Shift+1'], mac: ['Cmd+Option+1'] },
    action: 'create-session'
  },
  {
    id: 'new-claude',
    group: 'sessions',
    label: 'Abrir Claude Code',
    keys: { other: ['Ctrl+Shift+2'], mac: ['Cmd+Option+2'] },
    action: 'create-session'
  },
  {
    id: 'new-codex',
    group: 'sessions',
    label: 'Abrir Codex',
    keys: { other: ['Ctrl+Shift+3'], mac: ['Cmd+Option+3'] },
    action: 'create-session'
  },
  {
    id: 'next-waiting',
    group: 'sessions',
    label: 'Ir para a próxima sessão que precisa de você',
    keys: { other: ['Ctrl+Shift+J'], mac: ['Cmd+J'] },
    action: 'next-waiting'
  },
  {
    id: 'last-session',
    group: 'sessions',
    label: 'Voltar à última sessão',
    keys: { other: ['Ctrl+Shift+O'], mac: ['Cmd+Shift+O'] },
    action: 'last-session'
  },
  {
    id: 'next-session',
    group: 'sessions',
    label: 'Próxima sessão do projeto',
    keys: { other: ['Ctrl+Tab'], mac: ['Ctrl+Tab'] },
    action: 'cycle-session'
  },
  {
    id: 'previous-session',
    group: 'sessions',
    label: 'Sessão anterior do projeto',
    keys: { other: ['Ctrl+Shift+Tab'], mac: ['Ctrl+Shift+Tab'] },
    action: 'cycle-session'
  },
  {
    id: 'rename-session',
    group: 'sessions',
    label: 'Renomear a sessão em foco',
    keys: { other: ['Ctrl+Shift+R'], mac: ['Cmd+Shift+R'] },
    action: 'rename-session'
  },
  {
    id: 'rename-selected',
    group: 'sessions',
    label: 'Renomear a sessão selecionada na lateral',
    keys: { other: ['F2'], mac: ['F2'] }
  },
  {
    id: 'close-session',
    group: 'sessions',
    label: 'Encerrar a sessão em foco',
    keys: { other: ['Ctrl+Shift+Q'], mac: ['Cmd+Shift+W'] },
    action: 'close-session'
  },
  {
    id: 'focus-toward',
    group: 'panes',
    label: 'Ir para o painel ao lado',
    keys: {
      other: ['Ctrl+Shift+←', 'Ctrl+Shift+↑', 'Ctrl+Shift+↓', 'Ctrl+Shift+→'],
      mac: ['Cmd+Option+←', 'Cmd+Option+↑', 'Cmd+Option+↓', 'Cmd+Option+→']
    },
    action: 'focus-toward'
  },
  {
    id: 'focus-pane',
    group: 'panes',
    label: 'Ir para o painel 1 a 4',
    keys: { other: ['Alt+1', 'Alt+2', 'Alt+3', 'Alt+4'], mac: ['Cmd+1', 'Cmd+2', 'Cmd+3', 'Cmd+4'] },
    action: 'focus-pane'
  },
  {
    id: 'toggle-maximized',
    group: 'panes',
    label: 'Focar em um painel ou voltar à grade',
    keys: { other: ['Ctrl+Shift+M'], mac: ['Cmd+M'] },
    action: 'toggle-maximized'
  },
  {
    id: 'hide-pane',
    group: 'panes',
    label: 'Tirar da tela, sem encerrar a sessão',
    keys: { other: ['Ctrl+Shift+W'], mac: ['Cmd+W'] },
    action: 'hide-pane'
  },
  {
    id: 'previous-project',
    group: 'projects',
    label: 'Projeto anterior',
    keys: { other: ['Ctrl+Shift+PageUp'], mac: ['Cmd+Shift+↑'] },
    action: 'cycle-project'
  },
  {
    id: 'next-project',
    group: 'projects',
    label: 'Próximo projeto',
    keys: { other: ['Ctrl+Shift+PageDown'], mac: ['Cmd+Shift+↓'] },
    action: 'cycle-project'
  },
  {
    id: 'areas',
    group: 'projects',
    label: 'Trocar de área',
    keys: { other: ['Ctrl+Shift+S'], mac: ['Cmd+Shift+S'] },
    action: 'areas'
  },
  {
    id: 'toggle-now',
    group: 'projects',
    label: 'Abrir Agora ou voltar ao projeto',
    keys: { other: ['Ctrl+Shift+A'], mac: ['Cmd+Shift+A'] },
    action: 'toggle-now'
  },
  {
    id: 'toggle-monitor',
    group: 'projects',
    label: 'Abrir o Monitor, ou voltar ao projeto',
    keys: { other: ['Ctrl+Shift+G'], mac: ['Cmd+Shift+G'] },
    action: 'toggle-monitor'
  },
  {
    id: 'toggle-panel',
    group: 'projects',
    label: 'Alternar entre Terminais e Painel',
    keys: { other: ['Ctrl+Shift+L'], mac: ['Cmd+Shift+L'] },
    action: 'toggle-panel'
  },
  {
    id: 'copy',
    group: 'terminal',
    label: 'Copiar a seleção',
    keys: { other: ['Ctrl+Shift+C'], mac: ['Cmd+C'] },
    action: 'copy'
  },
  {
    id: 'paste',
    group: 'terminal',
    label: 'Colar',
    keys: { other: ['Ctrl+Shift+V'], mac: ['Cmd+V'] },
    action: 'paste'
  },
  {
    id: 'newline',
    group: 'terminal',
    label: 'Quebra de linha no Claude Code e no Codex',
    keys: { other: ['Shift+Enter'], mac: ['Shift+Enter'] },
    action: 'newline'
  },
  {
    id: 'open-link',
    group: 'terminal',
    label: 'Abrir um link do terminal',
    keys: { other: ['Ctrl+clique'], mac: ['Cmd+clique'] }
  },
  {
    id: 'search',
    group: 'general',
    label: 'Buscar sessão, projeto ou ação',
    keys: { other: ['Ctrl+Shift+K'], mac: ['Cmd+K'] },
    action: 'search'
  },
  {
    id: 'settings',
    group: 'general',
    label: 'Abrir Configurações',
    keys: { other: ['Ctrl+Shift+,'], mac: ['Cmd+,'] },
    action: 'settings'
  },
  {
    id: 'shortcuts',
    group: 'general',
    label: 'Abrir os atalhos do teclado',
    keys: { other: ['Ctrl+Shift+/'], mac: ['Cmd+/'] },
    action: 'shortcuts'
  }
])

export type ShortcutId = (typeof shortcuts)[number]['id']

const combinations = (id: ShortcutId, platform: Platform): string[] => {
  const { keys } = shortcuts.find((shortcut) => shortcut.id === id)!
  return platform === 'darwin' ? keys.mac : keys.other
}

/** As the person reads them. */
export const keysOf = (id: ShortcutId, platform: Platform): string => combinations(id, platform).join(', ')

/**
 * Key by key. The combinations that differ only in the last key are one group:
 * the modifiers and then each of those keys.
 */
export function keyGroupsOf(id: ShortcutId, platform: Platform): string[][] {
  const groups = new Map<string, string[]>()
  for (const combination of combinations(id, platform)) {
    const keys = combination.split('+')
    const last = keys.pop()!
    const held = keys.join('+')
    const group = groups.get(held)
    if (group) group.push(last)
    else groups.set(held, [...keys, last])
  }
  return [...groups.values()]
}

/** What else a person may call a key, as `plain` leaves it. */
const otherNames: Partial<Record<string, string[]>> = {
  Ctrl: ['control'],
  '←': ['setas', 'esquerda'],
  '↑': ['setas', 'cima'],
  '↓': ['setas', 'baixo'],
  '→': ['setas', 'direita'],
  '/': ['?', 'barra'],
  ',': ['virgula'],
  PageUp: ['pgup', 'up'],
  PageDown: ['pgdn', 'down']
}

/** The ones among `items` with all the words of `query` in the name, or all of them in the keys. */
export function findShortcuts(query: string, platform: Platform, items: Shortcut[] = shortcuts): Shortcut[] {
  const words = plain(query).split(/[\s+]+/).filter(Boolean)
  const byName = ({ label }: Shortcut) => words.every((word) => ` ${plain(label)}`.includes(` ${word}`))
  const byKeys = (same: (name: string, word: string) => boolean) =>
    items.filter(({ id }) =>
      keyGroupsOf(id, platform).some((group) => {
        const names = group.flatMap((key) => [plain(key), ...(otherNames[key] ?? [])])
        return words.every((word) => names.some((name) => same(name, word)))
      })
    )
  // With `T`, not the ones with Tab too. Without such a key, it is still being typed.
  const exact = byKeys((name, word) => name === word)
  const withKeys = exact.length > 0 ? exact : byKeys((name, word) => name.startsWith(word))
  return items.filter((shortcut) => byName(shortcut) || withKeys.includes(shortcut))
}

/** The names of `KeyboardEvent`, where they are others. */
const ariaNames: Partial<Record<string, string>> = {
  Ctrl: 'Control',
  Cmd: 'Meta',
  Option: 'Alt',
  '←': 'ArrowLeft',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
  '→': 'ArrowRight'
}

/** The value of `aria-keyshortcuts`. */
export const ariaKeysOf = (id: ShortcutId, platform: Platform): string =>
  combinations(id, platform)
    .map((combination) =>
      combination
        .split('+')
        .map((key) => ariaNames[key] ?? key)
        .join('+')
    )
    .join(' ')

/** For a button that does what a shortcut does. Without an id, the shortcut would not do the same as the button now. */
export const hintProps = (text: string, id: ShortcutId | undefined, platform: Platform) =>
  id === undefined
    ? { title: text }
    : { title: `${text} (${keysOf(id, platform)})`, 'aria-keyshortcuts': ariaKeysOf(id, platform) }
