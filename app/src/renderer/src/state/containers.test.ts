import { describe, expect, it } from 'vitest'
import type { Container } from '../../../shared/api'
import { container, project } from '../test-support/fake-termo'
import { containerName, containersElsewhere, containersOf, containerStatus, shownStatus } from './containers'

const db = (more: Partial<Container>) => container('db', 'p', more)

describe('containerStatus', () => {
  it.each([
    [{}, 'running'],
    [{ health: 'healthy' }, 'running'],
    [{ health: 'starting' }, 'starting'],
    [{ health: 'unhealthy' }, 'unhealthy'],
    [{ state: 'paused', health: 'unhealthy' }, 'paused'],
    [{ state: 'restarting', exitCode: 1 }, 'restarting'],
    [{ state: 'exited', exitCode: 0 }, 'stopped'],
    [{ state: 'exited', exitCode: 137 }, 'stopped'],
    [{ state: 'exited', exitCode: 143 }, 'stopped'],
    [{ state: 'exited', exitCode: null }, 'stopped'],
    [{ state: 'exited', exitCode: 1 }, 'failed'],
    [{ state: 'exited', exitCode: 139 }, 'failed']
  ] as [Partial<Container>, string][])('of %j is %s', (more, status) => {
    expect(containerStatus(db(more))).toBe(status)
  })

  it('gives way to what is being done', () => {
    const statuses = (['start', 'stop', 'restart', undefined] as const).map((verb) => shownStatus(db({}), verb))
    expect(statuses).toEqual(['starting', 'stopping', 'restarting', 'running'])
  })
})

it('names each one of a service that has many', () => {
  expect([db({}), db({ id: 'infra/db/2' })].map(containerName)).toEqual(['db', 'db 2'])
})

it('finds those of a project, and counts those of the others', () => {
  const all = [db({}), container('api', 'q'), container('job', 'q', { state: 'exited', exitCode: 2 }), container('x', null)]
  expect(containersOf(all, 'q').map(({ service }) => service)).toEqual(['api', 'job'])
  expect(containersOf(all, null)).toEqual([])
  expect(containersElsewhere(all.slice(0, 3), [project('p')])).toEqual({ running: 1, failed: 1 })
})
