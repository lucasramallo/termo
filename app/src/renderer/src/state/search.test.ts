import { describe, expect, it, vi } from 'vitest'
import { environment, project, service, serviceItem, session, withAgent } from '../test-support/fake-termo'
import { find, searchItems } from './search'
import type { State } from './store'

const state = (change: Partial<State> = {}) =>
  ({
    view: 'project',
    requests: [],
    projects: [project('api'), project('web'), project('api2', '/other/api')],
    sessions: [
      session(1, 'api', { title: 'Terminal' }),
      session(2, 'api', { title: 'Migração do banco', kind: 'claude', ...withAgent('working', { since: 9 }) }),
      session(3, 'web', { title: 'deploy', kind: 'codex', ...withAgent('needs', { since: 8, name: 'codex' }) }),
      session(4, 'web', { title: 'testes', status: 'exited', exitCode: 2 }),
      session(5, 'api2', { title: 'web sockets', ...withAgent('needs', { since: 5 }) })
    ],
    layout: { version: 1, projectId: 'web', open: [], panes: {}, split: 0.5 },
    ...change
  }) as State

const names = (query: string, change?: Partial<State>) => find(searchItems(state(change)), query).map(({ name }) => name)
const notes = (query: string) => find(searchItems(state()), query).map(({ name, note }) => `${name} | ${note}`)

describe('the search', () => {
  it('starts with the ones that wait, and then goes by urgency', () => {
    const all = [
      'web sockets',
      'deploy',
      'Migração do banco',
      'Terminal',
      'testes',
      'api',
      'web',
      'api',
      'Abrir Agora',
      'Abrir Monitor',
      'Nova sessão: Claude Code',
      'Nova sessão: Codex',
      'Nova sessão: Terminal',
      'Adicionar projeto',
      'Atalhos do teclado'
    ]
    expect(names('')).toEqual(all)
    expect(names('  ')).toEqual(all)
  })

  it('tells apart sessions and projects', () => {
    expect(notes('').slice(0, 9)).toEqual([
      'web sockets | Claude Code · api (other)',
      'deploy | Codex · web',
      'Migração do banco | Claude Code · api (work)',
      'Terminal | api (work)',
      'testes | Terminal · código 2 · web',
      'api | Projeto · work',
      'web | Projeto',
      'api | Projeto · other',
      'Abrir Agora | Ação'
    ])
    expect(notes('nova codex')).toEqual(['Nova sessão: Codex | Ação · web'])
  })

  it('ignores case and accents, as typed or as written', () => {
    expect(names('MIGRACAO')).toEqual(['Migração do banco'])
    expect(names('migração')).toEqual(['Migração do banco'])
    expect(names('migração'.normalize('NFD'))).toEqual(['Migração do banco'])
    expect(names('têstes')).toEqual(['testes'])
  })

  it('takes several words in any order, all of them', () => {
    expect(names('web deploy')).toEqual(['deploy'])
    expect(names(' deploy   web ')).toEqual(['deploy'])
    expect(names('deploy api')).toEqual([])
  })

  it('finds by project, folder, kind and status', () => {
    expect(names('other')).toEqual(['web sockets', 'api'])
    // In the name counts for more than beside it.
    expect(names('claude')).toEqual(['Nova sessão: Claude Code', 'web sockets', 'Migração do banco'])
    // The ones that wait go before what only has less beside its name.
    expect(names('work').slice(0, 2)).toEqual(['Migração do banco', 'Terminal'])
    expect(names('precisa')).toEqual(['web sockets', 'deploy'])
  })

  it('puts first the whole name, then its start, the start of a word, and the rest', () => {
    const projects = [project('p', '/w/minha-api'), project('q', '/w/rapid'), project('r', '/w/apis'), project('s', '/w/api')]
    expect(names('api', { projects, sessions: [session(1, 's', { title: 'logs' })] })).toEqual([
      'api',
      'apis',
      'minha-api',
      'rapid',
      'logs'
    ])
  })

  it('offers only what can be done', () => {
    expect(names('agora', { view: 'now' })).toEqual([])
    expect(names('monitor', { view: 'monitor' })).toEqual([])
    expect(names('', { projects: [], sessions: [], layout: { ...state().layout, projectId: null } })).toEqual([
      'Abrir Agora',
      'Abrir Monitor',
      'Adicionar projeto',
      'Atalhos do teclado'
    ])
  })

  it('does what each one says', () => {
    const actions = {
      showSession: vi.fn(),
      selectProject: vi.fn(),
      focusTerminal: vi.fn(),
      openNow: vi.fn(),
      createSession: vi.fn(),
      addProject: vi.fn(),
      openShortcuts: vi.fn()
    }
    for (const query of ['deploy', 'projeto web', 'agora', 'nova terminal', 'adicionar', 'atalhos']) {
      find(searchItems(state()), query)[0]!.run(actions as never)
    }
    expect(actions.showSession).toHaveBeenCalledWith(3)
    expect(actions.selectProject).toHaveBeenCalledWith('web')
    expect(actions.focusTerminal).toHaveBeenCalledTimes(1)
    expect(actions.openNow).toHaveBeenCalledTimes(1)
    expect(actions.createSession).toHaveBeenCalledWith('web', 'shell')
    expect(actions.addProject).toHaveBeenCalledTimes(1)
    expect(actions.openShortcuts).toHaveBeenCalledTimes(1)
  })

  it('has the environments, with only what can be done to each one now', () => {
    const of = (phase: 'idle' | 'starting', asked = {}) =>
      names('loja', {
        environments: [environment('e', [serviceItem('s')], 'Loja')],
        environmentProgress: [{ id: 'e', phase, items: [{ key: 's', state: 'stopped', detail: null }] }],
        services: [service('s', 'api')],
        containers: [],
        starting: [],
        panels: [],
        asked
      })
    expect(of('idle')).toEqual(['Loja', 'Iniciar Loja'])
    expect(of('starting')).toEqual(['Loja', 'Parar Loja'])
    expect(of('idle', { e: { how: 'start' } })).toEqual(['Loja'])
    expect(names('novo ambiente')).toEqual([])
  })
})
