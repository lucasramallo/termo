// What the engine measures. It is apart from the state of the store because it
// changes every 2 s: only what shows a number follows it.

import { useEffect, useSyncExternalStore } from 'react'
import type { MonitorSample, TermoApi, Usage } from '../../../shared/api'
import { useStoreContext } from './store'

/** How many samples the bars show. */
export const HISTORY = 21

export interface MeasuredUsage extends Usage {
  /** Of the CPU, from the oldest to the newest, which is `cpu`. */
  history: number[]
}

export type Monitor = ReturnType<typeof createMonitor>

export function createMonitor(api: Pick<TermoApi, 'watchMonitor' | 'onEvent'>) {
  let watchers = 0
  let machine: MonitorSample['machine'] | null = null
  /** Why nothing is measured. */
  let failure: string | null = null
  let usages = new Map<number, MeasuredUsage>()
  let stopEvents: (() => void) | undefined
  const listeners = new Set<() => void>()
  const tell = () => {
    for (const listener of listeners) listener()
  }

  function take(sample: MonitorSample): void {
    machine = sample.machine
    failure = null
    // The ones that are not there have ended, and their numbers with them.
    usages = new Map(
      sample.sessions.map((usage) => {
        const history = [...(usages.get(usage.id)?.history ?? []), usage.cpu].slice(-HISTORY)
        return [usage.id, { ...usage, history }]
      })
    )
    tell()
  }

  return {
    /** Measures until the function returned is called. The engine is asked only once for all. */
    watch(): () => void {
      watchers += 1
      if (watchers === 1) {
        stopEvents = api.onEvent(({ event, data }) => {
          if (event === 'monitor.sample') take(data)
        })
        const stop = stopEvents
        void api.watchMonitor(true).then((result) => {
          // Refused on Windows and by an engine from before this. Another may have come since.
          if (result.ok || stopEvents !== stop || machine) return
          failure = result.message
          tell()
        })
      }
      let watching = true
      return () => {
        if (!watching) return
        watching = false
        watchers -= 1
        if (watchers > 0) return
        stopEvents?.()
        stopEvents = undefined
        void api.watchMonitor(false)
        // By the next time they would be old.
        machine = null
        failure = null
        usages = new Map()
        tell()
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    /** The same object until there is another sample. Undefined if nothing is known. */
    usageOf: (sessionId: number | undefined): MeasuredUsage | undefined =>
      sessionId === undefined ? undefined : usages.get(sessionId),
    getMachine: () => machine,
    getFailure: () => failure
  }
}

/** Measures while mounted and `on`. */
export function useMeasures(on: boolean): void {
  const { monitor } = useStoreContext()
  useEffect(() => (on ? monitor.watch() : undefined), [monitor, on])
}

export function useUsage(sessionId: number | undefined): MeasuredUsage | undefined {
  const { monitor } = useStoreContext()
  return useSyncExternalStore(monitor.subscribe, () => monitor.usageOf(sessionId))
}

/** The computer, or why it is not measured. Neither, before the first sample. */
export function useMachine(): { machine: MonitorSample['machine'] | null; failure: string | null } {
  const { monitor } = useStoreContext()
  return {
    machine: useSyncExternalStore(monitor.subscribe, monitor.getMachine),
    failure: useSyncExternalStore(monitor.subscribe, monitor.getFailure)
  }
}
