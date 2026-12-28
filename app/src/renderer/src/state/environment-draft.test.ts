import { describe, expect, it } from 'vitest'
import { container, containerItem, environment, project, service, serviceItem } from '../test-support/fake-termo'
import { choicesOf, dependentsOf, type Draft, draftOf, environmentProblem, itemsOf, mark, setNeed } from './environment-draft'

const projects = [project('loja'), project('blog')]
const services = [service('site', 'blog'), service('api', 'loja')]
const db = container('db', 'loja')
const choices = (containers = [db], of = undefined as Parameters<typeof choicesOf>[3]) =>
  choicesOf(projects, services, containers, of)
const idOf = (name: string, all = choices()) => all.find((choice) => choice.name === name)!.id

describe('what can be in an environment', () => {
  it('is every service, by project, and then every container, by Compose project', () => {
    const far = container('db', null, { id: 'away/db/1', composeProject: 'away', folder: '/away', files: ['/away/compose.yaml'] })
    expect(choices([db, far]).map(({ group, name }) => `${group}: ${name}`)).toEqual([
      'loja: api',
      'blog: site',
      'Contêineres de away: db',
      'Contêineres de infra: db'
    ])
  })

  it('has one for the many containers of a service, and what the environment already had', () => {
    const second = container('db', 'loja', { id: 'infra/db/2' })
    const gone = { ...containerItem('fila', 'loja'), folder: '/work/loja/infra' }
    const all = choices([db, second], environment('e', [containerItem('db', 'loja'), gone]))
    expect(all.map(({ group, name }) => `${group}: ${name}`)).toEqual([
      'loja: api',
      'blog: site',
      'Contêineres de infra: db',
      'Contêineres de infra: fila'
    ])
  })

  it('has once, and chosen, a container that the environment has without its files', () => {
    const of = environment('e', [{ ...containerItem('db', 'loja'), files: [] }])
    const all = choices([db], of)
    expect(all.map(({ group, name }) => `${group}: ${name}`)).toEqual(['loja: api', 'blog: site', 'Contêineres de infra: db'])
    // It is saved as it was.
    expect(itemsOf(draftOf(of), all, of)).toEqual(of.items)
  })
})

describe('the draft', () => {
  const [api, site, database] = [idOf('api'), idOf('site'), idOf('db')]
  const all = [api, site, database].reduce<Draft>((draft, id) => mark(draft, id, true), new Map())

  it('never lets one depend on what already depends on it, even through another', () => {
    const chain = setNeed(setNeed(all, site, api, true), api, database, true)
    expect(dependentsOf(chain, database)).toEqual(new Set([database, api, site]))
    expect(dependentsOf(chain, api)).toEqual(new Set([api, site]))
    expect(dependentsOf(chain, site)).toEqual(new Set([site]))
    expect(dependentsOf(setNeed(chain, api, database, false), database)).toEqual(new Set([database]))
  })

  it('forgets what is unmarked, also as a need', () => {
    const chain = setNeed(all, api, database, true)
    const without = mark(chain, database, false)
    expect([...without]).toEqual([
      [api, []],
      [site, []]
    ])
    expect(mark(without, database, true).get(api)).toEqual([])
  })

  it('becomes items with names as keys, each one a different one', () => {
    const away = container('db', null, { folder: '/away', files: [] })
    const known = choices([db, away])
    const both = known.filter(({ name }) => name === 'db').map(({ id }) => id)
    const draft = both.reduce<Draft>((draft, id) => mark(draft, id, true), new Map())
    const items = itemsOf(setNeed(draft, both[0]!, both[1]!, true), known, undefined)
    expect(items.map(({ key, needs }) => [key, needs])).toEqual([
      ['db', ['db 2']],
      ['db 2', []]
    ])
    expect(items[1]).toEqual({ key: 'db 2', needs: [], type: 'container', folder: '/away', files: [], service: 'db' })
  })

  it('keeps the keys that the environment had, and gives none of them to another', () => {
    const old = environment('e', [{ ...serviceItem('site'), key: 'api' }, { ...containerItem('db', 'loja', 'api'), key: 'x' }])
    const known = choices([db], old)
    const draft = draftOf(old)
    expect(itemsOf(draft, known, old).map(({ key, needs }) => [key, needs])).toEqual([
      ['api', []],
      ['x', ['api']]
    ])
    expect(itemsOf(mark(draft, api, true), known, old).map(({ key }) => key)).toEqual(['api 2', 'api', 'x'])
  })

  it('has to have a name and something in it', () => {
    expect(environmentProblem(' ', 1)).toBe('O nome precisa ter de 1 a 40 caracteres.')
    expect(environmentProblem('a'.repeat(41), 1)).toBe('O nome precisa ter de 1 a 40 caracteres.')
    expect(environmentProblem('Loja', 0)).toBe('Marque pelo menos um serviço ou contêiner.')
    expect(environmentProblem('Loja', 51)).toBe('Um ambiente pode ter até 50 itens.')
    expect(environmentProblem('á'.repeat(40), 50)).toBeNull()
  })

  it('tells apart one with other files from the container that exists', () => {
    const wrong = { key: 'wrong', needs: [], type: 'container' as const, folder: db.folder, files: ['/other.yaml'], service: db.service }
    const found = choices([db], { id: 'e', name: 'E', items: [wrong] })
    const other = found.find(({ target }) => target.type === 'container' && target.files[0] === '/other.yaml')!
    expect(other.group).toMatch(/, com outros arquivos do Compose$/)
    expect(other.about).toContain('/other.yaml')
    expect(found.filter(({ name }) => name === db.service)).toHaveLength(2)
  })
})
