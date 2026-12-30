// The layout of the window, in `layout.json`.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Layout } from '../shared/api'

const FILE = 'layout.json'

const isSessionId = (id: unknown) => Number.isInteger(id) && (id as number) >= 0 && (id as number) <= 0xffff_ffff

export function isLayout(value: unknown): value is Layout {
  const isObject = (x: unknown): x is object => typeof x === 'object' && x !== null && !Array.isArray(x)
  if (!isObject(value)) return false
  const { version, projectId, open, panes, split, order, area, areaProjects } = value as Partial<Record<keyof Layout, unknown>>
  return (
    version === 1 &&
    (projectId === null || typeof projectId === 'string') &&
    Array.isArray(open) &&
    open.every((id) => typeof id === 'string') &&
    isObject(panes) &&
    Object.values(panes).every((ids) => Array.isArray(ids) && ids.every(isSessionId)) &&
    typeof split === 'number' &&
    split >= 0 &&
    split <= 1 &&
    (order === undefined ||
      (isObject(order) &&
        Object.values(order).every((keys) => Array.isArray(keys) && keys.every((key) => typeof key === 'string')))) &&
    // Missing in the files from before there were areas.
    (area === undefined || area === null || typeof area === 'string') &&
    (areaProjects === undefined ||
      (isObject(areaProjects) && Object.values(areaProjects).every((id) => typeof id === 'string')))
  )
}

/** Null if there is none or it cannot be used. */
export function loadLayout(dir: string): Layout | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, FILE), 'utf8'))
    return isLayout(value) ? value : null
  } catch {
    return null
  }
}

/** Synchronous, so that saves cannot overtake one another. */
export function saveLayout(dir: string, layout: Layout): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = join(dir, `${FILE}.${process.pid}.tmp`)
  writeFileSync(temporary, JSON.stringify(layout))
  renameSync(temporary, join(dir, FILE))
}
