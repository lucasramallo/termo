import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { macMenu } from './menu'

/** What each role answers to on macOS without an accelerator of its own, from `menu-item-roles.ts` of Electron. */
const roleKeys: Record<string, string | null> = {
  about: null,
  services: null,
  hide: 'Cmd+H',
  hideOthers: 'Cmd+Option+H',
  unhide: null,
  quit: 'Cmd+Q',
  undo: 'Cmd+Z',
  redo: 'Cmd+Shift+Z',
  cut: 'Cmd+X',
  copy: 'Cmd+C',
  paste: 'Cmd+V',
  selectAll: 'Cmd+A',
  zoom: null,
  togglefullscreen: 'Ctrl+Cmd+F',
  front: null
}

const menus = macMenu()
const items = menus.flatMap(({ submenu }) => submenu as MenuItemConstructorOptions[])

describe('the menu of macOS', () => {
  it('has the menus of the app, of editing and of the window', () => {
    expect(menus.map(({ label }) => label)).toEqual(['Termo', 'Editar', 'Janela'])
    const roles = items.map(({ role }) => role)
    for (const role of ['quit', 'hide', 'undo', 'cut', 'copy', 'paste', 'selectAll']) expect(roles).toContain(role)
    expect(menus[2]!.role).toBe('window')
  })

  it('has only roles whose keys are known, which leaves out reloading the page', () => {
    for (const { role } of items) if (role) expect(Object.keys(roleKeys)).toContain(role)
    expect(items.filter(({ accelerator }) => accelerator !== undefined)).toEqual([])
  })

  it('takes no key from the list of shortcuts, other than to copy and paste', async () => {
    const { shortcuts } = await vi.importActual<{ shortcuts: { id: string; keys: { mac: string[] } }[] }>(
      '../renderer/src/state/shortcuts'
    )
    const sorted = (keys: string) => keys.split('+').sort().join('+')
    const owner = new Map(shortcuts.flatMap(({ id, keys }) => keys.mac.map((keys) => [sorted(keys), id] as const)))
    expect(owner.get(sorted('Cmd+Shift+R'))).toBe('rename-session')
    const taken = items.flatMap(({ role }) => owner.get(sorted((role && roleKeys[role]) || '')) ?? [])
    // The terminal answers to them first, and a field has no other way to do it.
    expect(taken).toEqual(['copy', 'paste'])
  })

  it('minimizes and closes the window without a key', () => {
    const window = { minimize: vi.fn(), close: vi.fn() }
    for (const label of ['Minimizar', 'Fechar janela']) {
      const item = items.find((item) => item.label === label)!
      expect(item.role).toBeUndefined()
      item.click!({} as never, window as never, {})
      item.click!({} as never, undefined, {})
    }
    expect([window.minimize.mock.calls.length, window.close.mock.calls.length]).toEqual([1, 1])
  })
})
