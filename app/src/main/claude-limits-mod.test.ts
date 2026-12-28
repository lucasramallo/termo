import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { pluginFiles } from './agent-plugins'

type Hook = ($: object, e: object, next: (e: object) => Promise<object>) => Promise<object>

const rateLimits = [
  { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-28T18:00:00Z' },
  { kind: 'seven_day', percentUsed: 41 }
]
const event = { rateLimits, cost: { usd: 1 }, context: { percent: 10 }, changed: ['cost'] }
const echoed = { changed: event.changed }

let dir: string
let hooks: Record<string, Hook>
let steps: unknown[]
let termod: string | undefined
let run: () => Promise<object>

const $ = {
  env: { get: async (name: string) => (name === 'TERMO_HOOK' ? termod : undefined) },
  process: {
    run: (...args: unknown[]) => {
      steps.push(args)
      return run()
    }
  }
}
const measure = (e: object = event) =>
  hooks['session.measure']!($, e, async (passed) => {
    steps.push(passed === e ? 'next' : 'next with another event')
    return echoed
  })

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'termo-test-'))
  // Found as Claude Code finds it.
  const { modules } = JSON.parse(pluginFiles('claude')['termo-status/hooks/hooks.json']!)
  const file = join(dir, modules[0])
  writeFileSync(file, pluginFiles('claude')[join('termo-status/hooks', modules[0])]!)
  const { register } = await import(/* @vite-ignore */ pathToFileURL(file).href)
  hooks = {}
  register((name: string, hook: Hook) => void (hooks[name] = hook))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

beforeEach(() => {
  steps = []
  termod = '/opt/termo/termod'
  run = async () => ({ exitCode: 0, stdout: '', stderr: '' })
})

it('listens only to the measures, and sends only the limits, after Claude Code went on', async () => {
  expect(Object.keys(hooks)).toEqual(['session.measure'])
  await expect(measure()).resolves.toBe(echoed)
  const [first, [argv, init], ...others] = steps as [string, [string[], { stdin: string; timeoutMs: number }]]
  expect([first, others]).toEqual(['next', []])
  expect(argv).toEqual(['/opt/termo/termod', 'limits', 'claude'])
  expect(Object.keys(init).sort()).toEqual(['stdin', 'timeoutMs'])
  expect(JSON.parse(init.stdin)).toEqual(rateLimits)
})

it.each(['', undefined])('does nothing outside Termo', async (value) => {
  termod = value
  await expect(measure()).resolves.toBe(echoed)
  expect(steps).toEqual(['next'])
})

it.each([{ ...event, rateLimits: [] }, { changed: [] }])('sends nothing without limits', async (e) => {
  await expect(measure(e)).resolves.toBe(echoed)
  expect(steps).toEqual(['next'])
})

it('ignores a termod that is older, too slow or gone', async () => {
  run = async () => ({ exitCode: 2, stdout: '', stderr: 'usage: termod serve' })
  await expect(measure()).resolves.toBe(echoed)
  run = () => Promise.reject(new Error('still running at the timeout'))
  await expect(measure()).resolves.toBe(echoed)
})
