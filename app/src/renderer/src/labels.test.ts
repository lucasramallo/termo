import { expect, it } from 'vitest'
import type { AgentStatus } from '../../shared/api'
import { activity, elapsed, exitDescription, exitLabel, folderHint, headline, kindNames, kinds, memoryLabel, memoryOfLabel, percentLabel, servicesElsewhereLabel, sessionNotes, shownKind, waitingElsewhereLabel } from './labels'
import { project, session, withAgent } from './test-support/fake-termo'

it('folderHint uses as much of the path as needed, and nothing for a unique name', () => {
  const paths = ['/a/loja/src/api', '/a/banco/src/api', '/a/web', '/api', 'C:\\x\\api']
  const projects = paths.map((path, i) => ({ ...project(String(i), path), name: path.split(/[\\/]/).at(-1)! }))
  expect(projects.map((item) => folderHint(item, projects))).toEqual(['loja/src', 'banco/src', undefined, '/api', 'x'])
})

it('calls a shell a terminal, after the agents', () => {
  expect(kinds.map((kind) => kindNames[kind])).toEqual(['Claude Code', 'Codex', 'Terminal'])
})

it('takes a terminal for its agent while there is one', () => {
  expect(shownKind(session(1, 'p', withAgent('idle', { name: 'codex' })))).toBe('codex')
  expect(shownKind(session(1, 'p', { agent: null }))).toBe('shell')
  expect(shownKind(session(1, 'p', { kind: 'claude' }))).toBe('claude')
})

it('tells how a service is, and the code only of one that failed', () => {
  const notes = (more: object) => sessionNotes(session(1, 'p', { kind: 'service', ...more }))
  expect(notes({})).toEqual(['Rodando'])
  expect(notes({ stopping: true })).toEqual(['Parando'])
  expect(notes({ status: 'exited', stopped: true, exitCode: 143 })).toEqual(['Parado'])
  expect(notes({ status: 'exited', exitCode: 1 })).toEqual(['Falhou', 'código 1'])
  expect(notes({ status: 'exited', exitCode: null })).toEqual(['Falhou'])
})

it('writes measures as in Brazil', () => {
  const MB = 1024 * 1024
  expect([0, 0.4, 3.5, 212.3].map(percentLabel)).toEqual(['0%', '0%', '4%', '212%'])
  expect([0, 84.4 * MB, 1023 * MB, 1023.6 * MB, 1.24 * 1024 * MB].map(memoryLabel)).toEqual([
    '0 MB',
    '84 MB',
    '1023 MB',
    '1,0 GB',
    '1,2 GB'
  ])
  expect(memoryOfLabel(11.24 * 1024 * MB, 32 * 1024 * MB)).toBe('11,2 de 32 GB')
})

it('counts the services of the other areas', () => {
  const label = (running: number, failed: number) => servicesElsewhereLabel({ running, failed })
  expect(label(1, 0)).toBe('1 serviço rodando em outra área')
  expect(label(3, 0)).toBe('3 serviços rodando em outra área')
  expect(label(0, 1)).toBe('1 serviço com falha em outra área')
  expect(label(2, 1)).toBe('2 serviços rodando e 1 com falha em outra área')
})

it('says once that a session ended, with the code if there is one', () => {
  const ended = (exitCode: number | null) => session(1, 'p', { status: 'exited', exitCode })
  expect([exitLabel(ended(0)), exitDescription(ended(0))]).toEqual(['código 0', 'Encerrada, código 0'])
  expect([exitLabel(ended(null)), exitDescription(ended(null))]).toEqual(['encerrada', 'Encerrada'])
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE

it.each([
  [-5, 'agora'],
  [MINUTE - 1, 'agora'],
  [MINUTE, '1 min'],
  [HOUR - 1, '59 min'],
  [HOUR, '1 h'],
  [24 * HOUR - 1, '23 h'],
  [72 * HOUR, '3 d']
])('tells %i ms as %s', (time, text) => expect(elapsed(1000, 1000 + time)).toBe(text))

const agents = (...statuses: (AgentStatus | null)[]) =>
  statuses.map((status, id) => session(id, 'p', { kind: 'claude', ...(status && withAgent(status)) }))

it.each<[string, (AgentStatus | null)[]]>([
  ['Uma sessão espera você', ['needs', 'working']],
  ['Duas sessões esperam você', ['needs', 'needs']],
  ['Seis sessões esperam você', Array(6).fill('needs')],
  ['7 sessões esperam você', Array(7).fill('needs')],
  ['Nada espera você. Os agents seguem trabalhando.', ['working', 'working', null]],
  ['Nada espera você. Um agent segue trabalhando.', ['working', 'done']],
  ['Nada espera você. Nenhum agent está trabalhando.', ['done', 'idle']],
  ['Nada espera você.', ['done', null]],
  ['Ainda não há status dos agents abertos.', [null]],
  ['Nenhum agent aberto.', []]
])('says "%s"', (text, statuses) => expect(headline(agents(...statuses))).toBe(text))

it('says when it speaks of a single area', () => {
  expect(headline(agents('working'), true)).toBe('Nada espera você nesta área. Um agent segue trabalhando.')
  expect(headline([], true)).toBe('Nenhum agent aberto nesta área.')
  expect(headline(agents('needs'), true)).toBe('Uma sessão espera você')
})

it('says how many wait in another area', () => {
  expect(waitingElsewhereLabel(1)).toBe('1 sessão espera você em outra área')
  expect(waitingElsewhereLabel(3)).toBe('3 sessões esperam você em outra área')
})

it('sums up a project', () => {
  const cases = [['working', 'working', 'needs'], ['needs', 'failed'], ['failed', 'done'], ['done', 'done'], ['idle'], []]
  expect(cases.map((statuses) => activity(agents(...(statuses as AgentStatus[]))))).toEqual([
    '2 agents trabalhando',
    'Esperando você',
    'Falhou',
    '2 para revisar',
    '1 agent aberto',
    'Sem agents'
  ])
})
