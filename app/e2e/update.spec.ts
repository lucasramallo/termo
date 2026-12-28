// Puts a version that was installed to use, with real engines.

import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { buildOf } from '../src/main/daemon-process'
import { binary, brokenBuild, otherBuild, startOldEngine } from '../src/main/test-support/engine'
import { appDir, expect, isAlive, Termo, test as base } from './fixtures'

/** An app whose engine is a file of its own, which the test can change. It is not open yet. */
const test = base.extend<{ termo: Termo; engine: string }>({
  engine: async ({}, provide) => {
    const folder = mkdtempSync(join(tmpdir(), 'termo-e2e-engine-'))
    const engine = join(folder, 'termod')
    copyFileSync(binary, engine)
    try {
      await provide(engine)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  },
  termo: async ({ engine }, provide) => {
    const termo = new Termo({ engine })
    try {
      await provide(termo)
    } finally {
      await termo.dispose()
    }
  }
})

const notice = (termo: Termo) => termo.page.getByRole('group', { name: 'Atualização' })
const updateButton = (termo: Termo) => notice(termo).getByRole('button', { name: 'Reiniciar para atualizar' })

/** With a shell running, closes the app, puts another engine in the place of its own and opens it again. */
async function openWithOldEngine(termo: Termo, engine: string, install: (path: string) => void): Promise<number> {
  await termo.launch()
  await termo.addProject()
  await expect(notice(termo)).toBeHidden()
  await termo.newSession()
  await termo.run('echo $$ > before')
  await expect.poll(() => termo.read('before')).toMatch(/^\d+\n$/)
  await termo.close()
  install(`${engine}.new`)
  renameSync(`${engine}.new`, engine)
  await termo.launch()
  await expect.poll(() => termo.screen()).toContain('echo $$ > before')
  await expect(updateButton(termo)).toBeVisible()
  return Number(termo.read('before'))
}

/** Another build, that waits for the file `go` when it is tried, and makes `asked` then. */
function slowBuild(termo: Termo, engine: string) {
  const asked = join(termo.root, 'asked')
  const go = join(termo.root, 'go')
  const install = (path: string) => {
    const other = otherBuild(`${engine}.other`)
    // No longer than the engine does, in case the test fails before.
    const wait = `n=0; while [ ! -e '${go}' ] && [ $n -lt 500 ]; do sleep 0.01; n=$((n + 1)); done`
    const check = `if [ "$1" = handoff-check ]; then : > '${asked}'; ${wait}; fi`
    writeFileSync(path, `#!/bin/sh\n${check}\nexec '${other}' "$@"\n`, { mode: 0o755 })
  }
  return { asked, go, install }
}

test('updates the engine with a click, keeping the shell and what is typed meanwhile', async ({ termo, engine }) => {
  test.skip(process.platform !== 'linux', 'only Linux replaces the engine')
  const { asked, go, install } = slowBuild(termo, engine)
  const shell = await openWithOldEngine(termo, engine, install)
  const { page } = termo
  const pid = (await termo.enginePid())!
  const pane = page.locator('section.pane').first()
  await page.evaluate(() => {
    const { document } = globalThis as unknown as { document: { querySelector(s: string): { marker?: boolean } } }
    document.querySelector('.terminal-view').marker = true
  })

  await updateButton(termo).click()
  await expect(notice(termo).getByRole('button', { name: 'Atualizando…' })).toBeDisabled()
  await expect(pane.locator('textarea')).toBeFocused()
  await expect.poll(() => existsSync(asked)).toBe(true)
  await termo.run('echo $$ typed >> after')
  await expect(pane).toBeVisible()
  expect(termo.read('after')).toBeUndefined()
  writeFileSync(go, '')

  await expect(notice(termo)).toBeHidden()
  await termo.expectFile('after', `${shell} typed\n`)
  await termo.run('echo $$ again >> after')
  await termo.expectFile('after', `${shell} typed\n${shell} again\n`)
  await expect.poll(() => termo.screen()).toContain('again >> after')
  // The history is there once, in the same terminal.
  expect((await termo.screen()).split('echo $$ > before')).toHaveLength(2)
  const kept = await page.evaluate(() => {
    const { document } = globalThis as unknown as { document: { querySelector(s: string): { marker?: boolean } } }
    return document.querySelector('.terminal-view').marker
  })
  expect(kept).toBe(true)
  expect(await termo.enginePid()).toBe(pid)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('keeps the session when the app is closed during the update', async ({ termo, engine }) => {
  test.skip(process.platform !== 'linux', 'only Linux replaces the engine')
  const { asked, go, install } = slowBuild(termo, engine)
  const shell = await openWithOldEngine(termo, engine, install)
  const pid = await termo.enginePid()
  await updateButton(termo).click()
  await expect.poll(() => existsSync(asked)).toBe(true)
  await termo.close()
  writeFileSync(go, '')
  await expect.poll(() => termo.engineBuild()).toBe(await buildOf(engine))
  await termo.launch()
  await expect.poll(() => termo.screen()).toContain('echo $$ > before')
  await expect(notice(termo)).toBeHidden()
  await termo.page.locator('section.pane textarea').focus()
  await termo.run('echo $$ > after')
  await termo.expectFile('after', `${shell}\n`)
  expect(await termo.enginePid()).toBe(pid)
})

test('keeps the session, and says why, when the new engine does not work', async ({ termo, engine }) => {
  test.skip(process.platform !== 'linux', 'only Linux replaces the engine')
  const shell = await openWithOldEngine(termo, engine, brokenBuild)
  const pid = await termo.enginePid()
  await updateButton(termo).click()
  await expect(notice(termo).getByRole('alert')).toContainText('continua')
  await expect(updateButton(termo)).toBeEnabled()
  await expect(termo.page.getByRole('dialog')).toHaveCount(0)
  await termo.run('echo $$ > after')
  await termo.expectFile('after', `${shell}\n`)
  expect(await termo.enginePid()).toBe(pid)
})

test('asks before it ends the sessions of an engine that cannot be replaced', async ({ termo }) => {
  const old = await startOldEngine(termo.env)
  try {
    await termo.launch()
    const { page } = termo
    await updateButton(termo).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Atualizar encerra 1 sessão em andamento. Ela não pode ser recuperada.')
    await expect(dialog.getByRole('button', { name: 'Cancelar' })).toBeFocused()
    await dialog.getByRole('button', { name: 'Cancelar' }).click()
    await expect(updateButton(termo)).toBeEnabled()
    expect(await termo.enginePid()).toBe(old)

    await updateButton(termo).click()
    await dialog.getByRole('button', { name: 'Encerrar e atualizar' }).click()
    await expect(notice(termo)).toBeHidden()
    await expect.poll(() => isAlive(old)).toBe(false)
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect((await termo.state()).sessions).toEqual([])
    await termo.addProject()
    await termo.newSession()
    await termo.run('echo new > new')
    await termo.expectFile('new', 'new\n')
  } finally {
    if (isAlive(old)) process.kill(old, 'SIGKILL')
  }
})

// TERMO_OLD_DAEMON_BIN is an engine built from a commit before 2026-12-28.
test('ends a real engine from before, once the person agrees', async ({ termo, engine }) => {
  const old = process.env['TERMO_OLD_DAEMON_BIN']
  test.skip(!old, 'needs an old engine')
  copyFileSync(old!, engine)
  await termo.launch()
  await termo.addProject()
  await termo.newSession()
  await termo.run('echo $$ > before')
  await expect.poll(() => termo.read('before')).toMatch(/^\d+\n$/)
  const pid = (await termo.enginePid())!
  await termo.close()
  copyFileSync(binary, `${engine}.new`)
  renameSync(`${engine}.new`, engine)
  await termo.launch()
  await updateButton(termo).click()
  await termo.page.getByRole('button', { name: 'Encerrar e atualizar' }).click()
  await expect(notice(termo)).toBeHidden()
  await expect.poll(() => isAlive(pid)).toBe(false)
  expect(isAlive(Number(termo.read('before')))).toBe(false)
  expect((await termo.state()).projects).toHaveLength(1)
  await termo.newSession()
})

/** What `npm run dist` makes, with this engine. Beside `node_modules`, so that Electron is only linked. */
async function makePackage(folder: string, version: string, engine: string): Promise<void> {
  execFileSync('cp', ['-al', join(appDir, 'node_modules/electron/dist'), folder])
  renameSync(join(folder, 'electron'), join(folder, 'termo'))
  const content = `${folder}.content`
  cpSync(join(appDir, 'out'), join(content, 'out'), { recursive: true })
  const description = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as object
  writeFileSync(join(content, 'package.json'), JSON.stringify({ ...description, version }))
  // It comes with electron-builder.
  const asar = createRequire(import.meta.url)('@electron/asar') as {
    createPackage(from: string, to: string): Promise<void>
  }
  await asar.createPackage(content, join(folder, 'resources/app.asar'))
  mkdirSync(join(folder, 'resources/bin'))
  copyFileSync(engine, join(folder, 'resources/bin/termod'))
}

/** The main processes of an installed app. */
function windowsOf(program: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        return readlinkSync(`/proc/${pid}/exe`) === program && !command.includes('--type=')
      } catch {
        return false
      }
    })
    .map(Number)
}

base('opens the version installed over the one that is open, which finishes the update', async ({}, testInfo) => {
  base.skip(process.platform !== 'linux', 'installs as on Linux')
  const root = testInfo.outputPath('installed')
  mkdirSync(root, { recursive: true })
  const app = join(root, 'app')
  const program = join(app, 'termo')
  const newEngine = otherBuild(join(root, 'termod'))
  await makePackage(app, '1.0.0', binary)
  await makePackage(join(root, 'app.new'), '2.0.0', newEngine)
  const termo = new Termo({ executablePath: program })
  try {
    await termo.launch()
    await termo.addProject()
    await termo.newSession()
    await termo.run('echo $$ > before')
    await expect.poll(() => termo.read('before')).toMatch(/^\d+\n$/)
    const pid = (await termo.enginePid())!
    const first = termo.app.process().pid!
    expect(windowsOf(program)).toEqual([first])
    await expect(notice(termo)).toBeHidden()

    // As `install-local.sh` does.
    renameSync(app, join(root, `app.old.${process.pid}`))
    renameSync(join(root, 'app.new'), app)
    await termo.app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.emit('focus'))
    await expect(updateButton(termo)).toBeVisible()
    const port = join(termo.env['TERMO_DATA_DIR']!, 'DevToolsActivePort')
    rmSync(port, { force: true })
    await updateButton(termo).click()

    await expect.poll(() => isAlive(first), { timeout: 15_000 }).toBe(false)
    await expect.poll(() => windowsOf(program).length, { timeout: 15_000 }).toBe(1)
    // The new window goes on listening for the test, as the first one was told to.
    await expect.poll(() => existsSync(port), { timeout: 15_000 }).toBe(true)
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${readFileSync(port, 'utf8').split('\n')[0]}`)
    await expect.poll(() => browser.contexts()[0]!.pages().length).toBe(1)
    termo.page = browser.contexts()[0]!.pages()[0]!
    await expect.poll(() => termo.screen()).toContain('echo $$ > before')
    await expect(notice(termo)).toBeHidden()
    await expect.poll(() => termo.engineBuild()).toBe(await buildOf(newEngine))
    expect(await termo.enginePid()).toBe(pid)
    await termo.page.locator('section.pane textarea').focus()
    await termo.run('echo $$ > after')
    await termo.expectFile('after', termo.read('before')!)
    expect(windowsOf(program)).toHaveLength(1)
    await browser.close()
  } finally {
    for (const pid of windowsOf(program)) {
      process.kill(pid, 'SIGTERM')
      await expect.poll(() => isAlive(pid)).toBe(false)
    }
    await termo.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
