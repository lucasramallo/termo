import { expect, it } from 'vitest'
import { filterConversations, groupByAge } from './history'

const at = (day: number, hour = 12) => new Date(2026, 5, day, hour).getTime()
const conversation = (id: string, at: number, projectId = 'p') => ({ id, projectId, title: id, at })

it('groups by the days of the calendar', () => {
  const list = [at(30, 0), at(29, 23), at(29, 0), at(28), at(23, 0), at(22), at(1)].map((at, n) => conversation(`${n}`, at))
  const old = conversation('old', new Date(2026, 1, 1).getTime())
  const groups = groupByAge([...list, old], at(30, 1))
  expect(groups.map(({ name, items }) => [name, ...items.map(({ id }) => id)])).toEqual([
    ['Hoje', '0'],
    ['Ontem', '1', '2'],
    ['Últimos 7 dias', '3', '4'],
    ['Últimos 30 dias', '5', '6'],
    ['Mais antigas', 'old']
  ])
})

it('finds by the title and by the project, without accents', () => {
  const list = [conversation('Migração do banco', 1), conversation('Deploy', 1, 'web')]
  const found = (query: string) => filterConversations(list, query, (id) => `Projeto ${id}`).map(({ title }) => title)
  expect(found(' ')).toHaveLength(2)
  expect(found('banco migracao')).toEqual(['Migração do banco'])
  expect(found('web dep')).toEqual(['Deploy'])
  expect(found('nada')).toEqual([])
})
