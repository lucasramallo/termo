import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Installation } from './installation'

describe('Installation', () => {
  let root: string
  let installation: Installation
  const app = () => join(root, 'app')

  function install(folder: string, content: string, time: number): void {
    mkdirSync(folder)
    for (const name of ['termo', 'app.asar']) {
      writeFileSync(join(folder, name), content)
      utimesSync(join(folder, name), time, time)
    }
  }
  /** As the installer does. */
  function swap(): void {
    renameSync(app(), join(root, 'app.old.1'))
    renameSync(join(root, 'app.new'), app())
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'termo-installation-'))
    install(app(), 'one', 1000)
    installation = new Installation([join(app(), 'termo'), join(app(), 'app.asar')], 30)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('notices another version in its place, and that it is gone again', async () => {
    await expect(installation.check()).resolves.toBe(false)
    install(join(root, 'app.new'), 'two', 2000)
    await expect(installation.check()).resolves.toBe(false)
    swap()
    await expect(installation.check()).resolves.toBe(true)
    expect(installation.replaced).toBe(true)
    rmSync(app(), { recursive: true })
    await expect(installation.check()).resolves.toBe(false)
  })

  it('takes the same package, installed again, for the same version', async () => {
    install(join(root, 'app.new'), 'one', 1000)
    swap()
    await expect(installation.check()).resolves.toBe(false)
  })

  it('ignores one that is missing, incomplete or still being written', async () => {
    renameSync(app(), join(root, 'app.old.1'))
    await expect(installation.check()).resolves.toBe(false)
    install(app(), 'two', 2000)
    writeFileSync(join(app(), 'app.asar'), '')
    await expect(installation.check()).resolves.toBe(false)
    writeFileSync(join(app(), 'app.asar'), 'half')
    const checked = installation.check()
    writeFileSync(join(app(), 'app.asar'), 'half and the rest')
    await expect(checked).resolves.toBe(false)
    await expect(installation.check()).resolves.toBe(true)
  })
})
