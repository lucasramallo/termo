import { beforeEach, expect, it, vi } from 'vitest'
import { FakeTermo } from '../test-support/fake-termo'
import { createMonitor, HISTORY, type Monitor } from './monitor'

let termo: FakeTermo
let monitor: Monitor
const machine = { cpu: 10, memoryUsed: 1, memoryTotal: 2 }
const sample = (...cpus: [id: number, cpu: number][]) =>
  termo.emit({
    event: 'monitor.sample',
    data: { machine, sessions: cpus.map(([id, cpu]) => ({ id, cpu, memory: 5, ports: [80] })) }
  })

beforeEach(() => {
  termo = new FakeTermo()
  monitor = createMonitor(termo)
})

it('asks the engine once for all that watch, and stops with the last', () => {
  const stops = [monitor.watch(), monitor.watch()]
  expect(termo.called('watchMonitor')).toEqual([[true]])
  stops[0]!()
  stops[0]!()
  expect(termo.called('watchMonitor')).toEqual([[true]])
  stops[1]!()
  expect(termo.called('watchMonitor')).toEqual([[true], [false]])
})

it('keeps the last samples of each session, until it ends', () => {
  const stop = monitor.watch()
  sample([1, 0], [2, 50])
  sample([1, 7])
  expect(monitor.usageOf(1)).toEqual({ id: 1, cpu: 7, memory: 5, ports: [80], history: [0, 7] })
  expect([monitor.usageOf(2), monitor.usageOf(undefined)]).toEqual([undefined, undefined])
  expect(monitor.getMachine()).toEqual(machine)
  for (let cpu = 0; cpu < 30; cpu += 1) sample([1, cpu])
  expect(monitor.usageOf(1)!.history).toHaveLength(HISTORY)
  expect(monitor.usageOf(1)!.history.at(-1)).toBe(29)
  stop()
})

it('keeps those of the servers that agents left, which an older engine does not send', () => {
  monitor.watch()
  const detected = [{ id: 'd', cpu: 3, memory: 9 }]
  termo.emit({ event: 'monitor.sample', data: { machine, sessions: [], detected } })
  expect(monitor.usageOf('d')).toEqual({ ...detected[0], history: [3] })
  termo.emit({ event: 'monitor.sample', data: { machine, sessions: [] } })
  expect(monitor.usageOf('d')).toBeUndefined()
})

it('keeps those of the containers too, which an older engine does not send', () => {
  const stop = monitor.watch()
  const containers = [{ id: 'infra/db/1', cpu: 3, memory: 9 }]
  termo.emit({ event: 'monitor.sample', data: { machine, sessions: [], containers } })
  expect(monitor.usageOf('infra/db/1')).toEqual({ ...containers[0], history: [3] })
  sample([1, 1])
  expect(monitor.usageOf('infra/db/1')).toBeUndefined()
  stop()
})

it('knows why nothing is measured, until something is', async () => {
  termo.errors.watchMonitor = 'Sem medidas.'
  const stop = monitor.watch()
  await vi.waitFor(() => expect(monitor.getFailure()).toBe('Sem medidas.'))
  sample([1, 1])
  expect(monitor.getFailure()).toBeNull()
  stop()
  const again = monitor.watch()
  again()
  await Promise.resolve()
  expect(monitor.getFailure()).toBeNull()
})

it('forgets when nobody watches, and tells who listens', () => {
  const listener = vi.fn()
  const unsubscribe = monitor.subscribe(listener)
  sample([1, 1])
  expect(listener).not.toHaveBeenCalled()
  const stop = monitor.watch()
  sample([1, 1])
  expect(listener).toHaveBeenCalledTimes(1)
  stop()
  expect(listener).toHaveBeenCalledTimes(2)
  expect([monitor.usageOf(1), monitor.getMachine()]).toEqual([undefined, null])
  unsubscribe()
})
