import { expect, it } from 'vitest'
import { service, serviceSession, session } from '../test-support/fake-termo'
import { nameFromCommand, serviceProblem, servicesOf, serviceStatus, sessionOf } from './services'

const api = service('api', 'p')

it('knows what a service is doing by its session', () => {
  const status = (more: object) => serviceStatus(serviceSession(1, api, more))
  expect(serviceStatus(undefined)).toBe('stopped')
  expect(status({})).toBe('running')
  expect(status({ stopping: true })).toBe('stopping')
  expect(status({ status: 'exited', stopped: true })).toBe('stopped')
  expect(status({ status: 'exited', exitCode: 1 })).toBe('failed')
})

it('finds what is of a project and of a service', () => {
  const site = service('site', 'q')
  expect(servicesOf([api, site], 'q')).toEqual([site])
  expect([servicesOf(null, 'p'), servicesOf([api], null)]).toEqual([[], []])
  const own = serviceSession(2, api)
  expect(sessionOf([session(1, 'p'), own], 'api')).toBe(own)
  expect(sessionOf([session(1, 'p')], 'api')).toBeUndefined()
})

it.each([
  ['npm run dev', 'dev'],
  ['pnpm --filter web dev', 'web'],
  ['PORT=3000 NODE_ENV=test npm start', 'start'],
  ['node --watch ./src/server.mjs', 'server'],
  ['python3 -u tools/worker.py', 'worker'],
  ['cd web && npm run dev', 'dev'],
  ['./bin/serve --port 80', 'serve'],
  ['docker compose up', 'docker'],
  ['cargo', 'cargo'],
  ['"/opt/my/redis-server"', 'redis-server'],
  ['', 'serviço'],
  ['&&', 'serviço'],
  ['x'.repeat(60), 'x'.repeat(40)]
])('names the service of %j', (command, name) => {
  expect(nameFromCommand(command)).toBe(name)
})

it('says why a service cannot be so, as the engine would', () => {
  expect(serviceProblem('api', 'x')).toBeNull()
  expect(serviceProblem('é'.repeat(40), 'x'.repeat(1000))).toBeNull()
  expect(serviceProblem('api', '  ')?.field).toBe('command')
  expect(serviceProblem('api', 'x'.repeat(1001))?.field).toBe('command')
  expect(serviceProblem(' ', 'x')?.field).toBe('name')
  expect(serviceProblem('é'.repeat(41), 'x')?.field).toBe('name')
})
