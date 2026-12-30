import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Conversations } from './conversations'

let home: string
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), 'termo-conversations-'))))
afterEach(() => rmSync(home, { recursive: true, force: true }))

const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const project = { id: 'p', path: '/work/my.app' }
const said = (content: unknown, more = {}) => ({ type: 'user', cwd: project.path, entrypoint: 'cli', message: { content }, ...more })

function keep(n: number, entries: unknown[], folder = '-work-my-app', name = `${idOf(n)}.jsonl`): void {
  const dir = join(home, '.claude/projects', folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
  utimesSync(join(dir, name), n, n)
}
const list = (conversations = new Conversations({ HOME: home })) => conversations.list([project])
const titles = async () => (await list()).map(({ title }) => title)

it('lists the conversations of a project, the newest first', async () => {
  keep(1, [said('conserta o\n  login')])
  keep(2, [said('oi'), { type: 'ai-title', aiTitle: 'velho' }, { type: 'ai-title', aiTitle: 'Deploy da API' }])
  expect(await list()).toEqual([
    { id: idOf(2), projectId: 'p', title: 'Deploy da API', at: 2000 },
    { id: idOf(1), projectId: 'p', title: 'conserta o login', at: 1000 }
  ])
})

it('takes the best name that there is', async () => {
  keep(1, [said('<command-name>/clear</command-name>'), said('nota', { isMeta: true }), said([{ type: 'text', text: 'em partes' }])])
  keep(2, [said('<x>'), { type: 'last-prompt', lastPrompt: 'o último' }])
  keep(3, [{ type: 'custom-title', customTitle: 'dado por mim' }, said('a'), { type: 'ai-title', aiTitle: 'gerado' }])
  expect(await titles()).toEqual(['dado por mim', 'o último', 'em partes'])
})

it('finds the name at the end of a long file', async () => {
  const long = Array.from({ length: 300 }, () => ({ type: 'assistant', text: 'é'.repeat(1000) }))
  keep(1, [said('oi'), ...long, { type: 'ai-title', aiTitle: 'no fim' }, { type: 'mode' }])
  expect(await titles()).toEqual(['no fim'])
})

it('leaves out what is not to go back to', async () => {
  keep(1, [said('de um programa', { entrypoint: 'sdk-cli' })])
  keep(2, [said('de outra pasta', { cwd: '/work/my/app' })])
  keep(3, [{ type: 'mode', cwd: project.path }])
  keep(4, [said('de um subagent')], undefined, 'agent-1.jsonl')
  keep(5, [said('de outro projeto')], '-work-my-app-2')
  writeFileSync(join(home, '.claude/projects/-work-my-app', `${idOf(6)}.jsonl`), 'null\n{"cut')
  expect(await list()).toEqual([])
})

it('reads again only what changed', async () => {
  const conversations = new Conversations({ HOME: home })
  keep(1, [said('um')])
  const [first] = await list(conversations)
  keep(1, [said('hum')])
  utimesSync(join(home, '.claude/projects/-work-my-app', `${idOf(1)}.jsonl`), 9, 9)
  expect(first!.title).toBe('um')
  expect((await list(conversations))[0]!.title).toBe('hum')
})

it('has none without Claude Code, and follows its folder', async () => {
  expect(await list()).toEqual([])
  keep(1, [said('oi')])
  expect(await list(new Conversations({ HOME: '/nonexistent', CLAUDE_CONFIG_DIR: join(home, '.claude') }))).toHaveLength(1)
})
