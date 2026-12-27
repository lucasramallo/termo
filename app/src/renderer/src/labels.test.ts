import { expect, it } from 'vitest'
import { exitDescription, exitLabel, folderHint, kindNames, kinds, shownKind } from './labels'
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

it('says once that a session ended, with the code if there is one', () => {
  const ended = (exitCode: number | null) => session(1, 'p', { status: 'exited', exitCode })
  expect([exitLabel(ended(0)), exitDescription(ended(0))]).toEqual(['código 0', 'Encerrada, código 0'])
  expect([exitLabel(ended(null)), exitDescription(ended(null))]).toEqual(['encerrada', 'Encerrada'])
})
