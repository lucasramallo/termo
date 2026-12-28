import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Layout } from '../shared/api'
import { loadLayout, saveLayout } from './layout-store'

const layout: Layout = { version: 1, projectId: 'p', open: ['p'], panes: { p: [1, 2] }, split: 0.56 }

describe('layout store', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'termo-layout-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('saves and loads, creating the directory and leaving no temporary file', () => {
    const dir = join(root, 'data')
    saveLayout(dir, layout)
    saveLayout(dir, { ...layout, projectId: null })
    expect(loadLayout(dir)).toEqual({ ...layout, projectId: null })
    expect(readdirSync(dir)).toEqual(['layout.json'])
  })

  it('keeps the area on screen, and takes a file from before there were areas', () => {
    const withAreas = { ...layout, area: 'Pessoal', areaProjects: { Pessoal: 'p' } }
    for (const saved of [layout, withAreas, { ...layout, area: null, areaProjects: {} }]) {
      saveLayout(root, saved)
      expect(loadLayout(root)).toEqual(saved)
    }
  })

  it('gives null without a file', () => {
    expect(loadLayout(root)).toBeNull()
  })

  it.each([
    'not json',
    'null',
    JSON.stringify({ ...layout, version: 2 }),
    JSON.stringify({ ...layout, projectId: 3 }),
    JSON.stringify({ ...layout, open: [1] }),
    JSON.stringify({ ...layout, panes: [] }),
    JSON.stringify({ ...layout, panes: { p: ['1'] } }),
    JSON.stringify({ ...layout, panes: { p: [-1] } }),
    JSON.stringify({ ...layout, panes: { p: [2 ** 32] } }),
    JSON.stringify({ ...layout, area: 3 }),
    JSON.stringify({ ...layout, areaProjects: ['p'] }),
    JSON.stringify({ ...layout, areaProjects: { Pessoal: 3 } }),
    JSON.stringify({ ...layout, areaProjects: null }),
    JSON.stringify({ ...layout, split: null }),
    JSON.stringify({ ...layout, split: 50 }),
    JSON.stringify({ ...layout, split: -0.1 })
  ])('gives null for an invalid file: %s', (text) => {
    writeFileSync(join(root, 'layout.json'), text)
    expect(loadLayout(root)).toBeNull()
  })
})
