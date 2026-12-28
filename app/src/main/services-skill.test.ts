import { describe, expect, it } from 'vitest'
import { SKILL_NAMES, servicesSkill } from './services-skill'

describe.each(['claude', 'codex'] as const)('the skill for %s', (agent) => {
  const text = servicesSkill(agent)
  const [, header, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(text)!

  it('has a name and a short description, which are always in the context', () => {
    const [name, description, ...others] = header!.split('\n')
    expect([name, others]).toEqual([`name: ${SKILL_NAMES[agent]}`, []])
    // Plain text in YAML: neither of these can be in it.
    expect(description!.replace(/^description: /, '')).not.toMatch(/: | #/)
    expect(description!.length).toBeLessThan(300)
  })

  it('gives an example that the engine takes', () => {
    const [, json] = /service apply <<'JSON'\n([^]*?)\nJSON\n/.exec(body!)!
    const request = JSON.parse(json!)
    expect(Object.keys(request)).toEqual(['environment', 'containers', 'services'])
    const items = [...request.containers, ...request.services]
    const names = items.map(({ name }) => name)
    for (const item of items) {
      expect(['name', 'folder', 'files', 'command', 'port', 'needs']).toEqual(expect.arrayContaining(Object.keys(item)))
      expect(item.folder).toMatch(/^\//)
      expect(names).toEqual(expect.arrayContaining(item.needs ?? []))
    }
    for (const { command } of request.services) expect(command).not.toMatch(/&|nohup|docker/)
  })

  it('tests for Termo before anything else, and tells what is not allowed', () => {
    expect(body!.indexOf('test -n "$TERMO_HOOK"')).toBe(body!.indexOf('$TERMO_HOOK') - 'test -n "'.length)
    // What Claude Code would replace or run while loading it.
    expect(text).not.toMatch(/\$(\d|ARGUMENTS|\{)|!`/)
    for (const rule of ['password', 'refuses', 'Never try to remove', 'anything else that ends']) expect(body).toContain(rule)
  })
})

it('talks about the sandbox only to Codex', () => {
  expect(servicesSkill('codex')).toContain('because of the sandbox')
  expect(servicesSkill('claude')).not.toContain('sandbox')
})
