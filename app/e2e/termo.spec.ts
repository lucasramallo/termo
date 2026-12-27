import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TermoApi } from '../src/shared/api'
import { expect, PROMPT, test } from './fixtures'

declare const window: {
  termo: TermoApi
  open(url: string): unknown
  location: { href: string }
  marker?: number
  FontFace: { prototype: { load(): Promise<unknown> } }
  releaseFonts?: () => void
}
declare const document: { querySelector(selector: string): unknown }

/** Sends the two queries a terminal answers, and reads the answers so that the shell does not. */
const QUERIES = "printf '\\033[c'; read -rsd c; printf '\\033[6n'; read -rsd R; echo answered"

test('runs a shell, on screen and on disk', async ({ termo }) => {
  await termo.addProject()
  // With the WebGL renderer, which the other tests leave out to read the rows.
  await termo.close()
  await termo.launch({ webgl: true })
  const { page } = termo
  await page.getByRole('navigation').getByRole('button', { name: 'Nova sessão' }).click()
  await page.getByRole('radio', { name: 'Shell' }).check()
  await page.getByRole('button', { name: 'Abrir sessão' }).click()
  await expect(page.locator('section.pane textarea')).toBeFocused()
  // What is typed before the terminal is attached is dropped, and these rows
  // cannot be read to know when that was: a command that does no harm cut in
  // half is repeated until it runs.
  await expect
    .poll(async () => {
      await termo.run(': > attached')
      return termo.read('attached')
    })
    .toBe('')
  await termo.run('echo "$SHELL $PWD" > out')
  await termo.expectFile('out', `/bin/bash ${termo.project}\n`)

  // No window on the screen of the person, and the sandbox on.
  const switches = await termo.app.evaluate(({ app }) => ({
    ozone: app.commandLine.getSwitchValue('ozone-platform'),
    noSandbox: app.commandLine.hasSwitch('no-sandbox'),
    display: process.env['DISPLAY'] ?? process.env['WAYLAND_DISPLAY'] ?? null
  }))
  expect(switches).toEqual({ ozone: 'headless', noSandbox: false, display: null })
})

test('keeps the session and its screen while the app is closed, typing nothing', async ({ termo }) => {
  await termo.addProject()
  const pane = await termo.newSession()
  await termo.run(QUERIES)
  await expect.poll(() => termo.screen(pane)).toContain('\nanswered\n')
  const [session] = (await termo.state()).sessions
  const engine = await termo.enginePid()
  await termo.run('cat -v > typed')

  await termo.close()
  await termo.launch()

  expect((await termo.state()).sessions).toMatchObject([{ id: session!.id, status: 'running' }])
  expect(await termo.enginePid()).toBe(engine)
  await expect.poll(() => termo.screen()).toContain('answered')
  await expect.poll(() => termo.screen()).toContain('cat -v > typed')
  await expect(termo.page.locator('section.pane textarea')).toBeFocused()
  // Input is dropped until the history has been processed, and so are the
  // replies to it: an echo of the key shows that it is over.
  await expect
    .poll(async () => {
      await termo.page.keyboard.type('.')
      return termo.screen()
    })
    .toMatch(/^\.+$/m)
  await termo.page.keyboard.press('Enter')
  await termo.page.keyboard.press('Control+d')
  await expect.poll(() => termo.read('typed')).toMatch(/^\.+\n$/)
})

test('reloads during output, typing nothing', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  await termo.run(QUERIES)
  await expect.poll(() => termo.screen()).toContain('\nanswered\n')
  // Numbered lines until `stop` appears, while `cat` records what is typed.
  await termo.run('(i=0; until [ -e stop ]; do echo tick-$((i+=1)); sleep 0.02; done) & cat -v > typed')
  const lastTick = async () => Math.max(0, ...[...(await termo.screen()).matchAll(/tick-(\d+)/g)].map((m) => +m[1]!))
  await expect.poll(lastTick).toBeGreaterThan(5)

  const before = await lastTick()
  await termo.page.evaluate(() => (window.marker = 1))
  await termo.page.reload()
  expect(await termo.page.evaluate(() => window.marker)).toBeUndefined()
  // Well past what the reload replayed.
  await expect.poll(lastTick).toBeGreaterThan(before + 50)
  writeFileSync(termo.file('stop'), '')
  await termo.page.locator('section.pane textarea').focus()
  await termo.run('typed-by-hand')
  await termo.page.keyboard.press('Control+d')
  await termo.expectFile('typed', 'typed-by-hand\n')
})

test('holds four panes, and a fifth takes the place of the focused one', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Shell', 'um')
  await termo.newSession('Claude Code')
  await termo.newSession('Codex')
  await termo.newSession('Shell', 'dois')
  const panes = termo.page.locator('section.pane .pane-title')
  await expect(panes).toHaveText(['um', 'Claude Code', 'Codex', 'dois'])

  await termo.page.keyboard.press('Alt+3')
  await termo.newSession('Shell', 'três')
  await expect(panes).toHaveText(['um', 'Claude Code', 'três', 'dois'])
  expect((await termo.state()).sessions.map(({ status }) => status)).toEqual(Array(5).fill('running'))

  // Shift+Enter breaks a line in an agent.
  await termo.page.keyboard.press('Alt+2')
  await termo.page.keyboard.press('Shift+Enter')
  const received = join(termo.home, 'claude-input')
  await expect.poll(() => readFileSync(received, 'utf8')).toBe('^[^M')
})

test('runs a very large output to its end, also with the window hidden', async ({ termo }) => {
  // Its two long waits do not fit in the limit of a test.
  test.slow()
  await termo.addProject()
  await termo.newSession()
  await termo.run('seq 1 300000; echo done > first')
  await termo.expectFile('first', 'done\n', 30_000)
  await expect.poll(() => termo.screen()).toContain(`\n300000\n${PROMPT.trim()}`)

  await termo.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  await termo.run('seq 1 300000; echo done > second')
  await termo.expectFile('second', 'done\n', 30_000)
})

test('stops an endless output with Ctrl+C', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  await termo.run('yes')
  await expect.poll(() => termo.screen()).toMatch(/(^y\n){10}/m)
  await termo.page.keyboard.press('Control+c')
  await termo.run('echo usable > after')
  await termo.expectFile('after', 'usable\n')
  await expect.poll(() => termo.screen()).toContain(PROMPT.trim())
})

test('pastes several lines whole', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  const paste = async (text: string) => {
    await termo.setClipboard(text)
    await termo.page.keyboard.press('Control+Shift+V')
  }

  // The shell asks for bracketed paste: nothing runs before Enter.
  await paste('echo one > one\necho two > two\n')
  await expect.poll(() => termo.screen()).toContain('echo two > two')
  expect([termo.read('one'), termo.read('two')]).toEqual([undefined, undefined])
  await termo.page.keyboard.press('Enter')
  await termo.expectFile('one', 'one\n')
  await termo.expectFile('two', 'two\n')

  // `cat` does not: every line arrives, in order.
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} áç 🚀\n`).join('')
  await termo.run('cat > pasted')
  await expect.poll(() => termo.screen()).toContain('cat > pasted')
  await paste(lines)
  await expect.poll(() => termo.screen()).toContain('line 2999')
  await termo.page.keyboard.press('Control+d')
  await termo.expectFile('pasted', lines)
})

test('pastes several lines whole after coming back to a long session', async ({ termo }) => {
  await termo.addProject()
  const pane = await termo.newSession('Shell', 'longa')
  // Like an agent: asks for bracketed paste once, and then writes more than the
  // engine keeps. `cat` records what it is sent. What the command prints is not
  // in its text, which is on screen from the start.
  await termo.run(`printf '\\033[?2004h'; seq 1000000 1400000; stty raw -echo; echo as''ked; cat -v > pasted`)
  await expect.poll(() => termo.screen(pane)).toContain('asked')

  await termo.page.keyboard.press('Control+Shift+W')
  await expect(termo.page.locator('section.pane')).toHaveCount(0)
  await termo.page.getByRole('navigation').getByRole('button', { name: 'longa', exact: true }).click()
  await expect.poll(() => termo.screen(pane)).toContain('asked')
  await expect(pane.locator('textarea')).toBeFocused()
  // Input is dropped until the history has been processed.
  await expect
    .poll(async () => {
      await termo.page.keyboard.type('.')
      return termo.read('pasted')
    })
    .toMatch(/^\.+$/)

  await termo.setClipboard('um\ndois\ntrês')
  await termo.page.keyboard.press('Control+Shift+V')
  await expect.poll(() => termo.read('pasted')).toMatch(/^\.+\^\[\[200~um\^Mdois\^MtrM-CM-\*s\^\[\[201~$/)
})

test('answers what a program asks when it starts', async ({ termo }) => {
  writeFileSync(
    join(termo.home, 'bin/codex'),
    `#!/bin/sh\nstty raw -echo\nprintf 'fake codex ready\\033[c'\nexec cat -v > "$HOME/codex-input"\n`
  )
  await termo.addProject()
  // The terminal waits for its fonts before it is attached: here, until the
  // program has asked.
  await termo.page.evaluate(() => {
    const { prototype } = window.FontFace
    const load = prototype.load
    const released = new Promise<void>((resolve) => (window.releaseFonts = resolve))
    prototype.load = async function () {
      await released
      return load.call(this)
    }
  })
  const session = termo.newSession('Codex')
  const received = () => {
    const path = join(termo.home, 'codex-input')
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
  await expect.poll(received).toBe('')
  await termo.page.evaluate(() => window.releaseFonts!())
  await session
  await expect.poll(received).toBe('^[[?1;2c')

  // Only once, however often it is shown.
  await termo.page.keyboard.press('Control+Shift+W')
  await termo.page.getByRole('navigation').getByRole('button', { name: 'Codex', exact: true }).click()
  await expect.poll(() => termo.screen()).toContain('fake codex ready')
  await expect
    .poll(async () => {
      await termo.page.keyboard.type('.')
      return received()
    })
    .toMatch(/^\^\[\[\?1;2c\.+$/)
})

test('tells that the engine is gone, and starts another', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  const engine = (await termo.enginePid())!
  process.kill(engine, 'SIGKILL')
  const banner = termo.page.getByRole('alert').filter({ hasText: 'O motor parou' })
  await expect(banner).toBeVisible()

  await banner.getByRole('button', { name: 'Reiniciar motor' }).click()
  await expect(banner).toBeHidden()
  await expect.poll(() => termo.enginePid()).not.toBe(engine)
  expect((await termo.state()).sessions).toEqual([])
  await expect(termo.page.locator('section.pane')).toHaveCount(0)
  await termo.newSession()
  await termo.run('echo back > back')
  await termo.expectFile('back', 'back\n')
})

test('restores the layout', async ({ termo }) => {
  await termo.addProject()
  for (const name of ['um', 'dois', 'três']) await termo.newSession('Shell', name)
  const { page } = termo
  await page.getByRole('button', { name: 'Trocar de lugar com dois' }).first().click()
  const splitter = page.getByRole('separator', { name: 'Largura das colunas' })
  await splitter.focus()
  await splitter.press('ArrowRight')
  await splitter.press('ArrowRight')
  const titles = page.locator('section.pane .pane-title')
  await expect(titles).toHaveText(['dois', 'um', 'três'])
  await expect(splitter).toHaveAttribute('aria-valuenow', '62')

  await termo.close()
  await termo.launch()

  await expect(termo.page.locator('section.pane .pane-title')).toHaveText(['dois', 'um', 'três'])
  await expect(termo.page.getByRole('separator')).toHaveAttribute('aria-valuenow', '62')
})

test('focuses the running app instead of opening another', async ({ termo }) => {
  await termo.app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    const state = globalThis as unknown as { focused: number }
    state.focused = 0
    window!.focus = () => void state.focused++
  })
  const second = spawn(termo.app.process().spawnfile, termo.args(), { env: termo.env, stdio: 'ignore' })
  try {
    await expect.poll(() => second.exitCode, { timeout: 15_000 }).toBe(0)
  } finally {
    second.kill('SIGKILL')
  }
  const after = () =>
    termo.app.evaluate(({ BrowserWindow }) => ({
      focused: (globalThis as unknown as { focused: number }).focused,
      windows: BrowserWindow.getAllWindows().length
    }))
  await expect.poll(after).toEqual({ focused: 1, windows: 1 })
})

test('refuses to navigate elsewhere or to open windows, but reloads', async ({ termo }) => {
  const { app, page } = termo
  await app.evaluate(({ BrowserWindow }) => {
    const state = globalThis as unknown as { navigations: boolean[] }
    state.navigations = []
    // After the listener of the app, so that it shows what that one decided.
    BrowserWindow.getAllWindows()[0]!.webContents.on('will-navigate', (event) => {
      state.navigations.push(event.defaultPrevented)
    })
  })
  const refused = () => app.evaluate(() => (globalThis as unknown as { navigations: boolean[] }).navigations)
  const elsewhere = join(termo.root, 'elsewhere.html')
  writeFileSync(elsewhere, '<title>elsewhere</title>')
  const loaded = page.url()

  await page.evaluate((url) => (window.location.href = url), pathToFileURL(elsewhere).href)
  await expect.poll(refused).toEqual([true])
  expect(page.url()).toBe(loaded)
  expect(await page.evaluate(() => window.open('https://example.invalid/') === null)).toBe(true)
  expect(app.windows()).toHaveLength(1)

  await page.evaluate(() => (window.marker = 1))
  await page.reload()
  expect(await page.evaluate(() => window.marker)).toBeUndefined()
  await expect(page.getByRole('navigation')).toBeVisible()
})

test('keeps typing in the terminal after clicks on nothing', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  const { page } = termo
  const places = {
    title: page.getByRole('heading', { level: 1 }),
    path: page.locator('.top-bar .path'),
    brand: page.locator('.brand'),
    sidebar: page.locator('.sidebar h2')
  }
  for (const [name, place] of Object.entries(places)) {
    await place.click()
    await expect(page.locator('section.pane textarea'), name).toBeFocused()
    await termo.run(`echo ${name} > ${name}`)
    await termo.expectFile(name, `${name}\n`)
  }

  await page.keyboard.press('Control+Shift+T')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.mouse.click(5, 5)
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.locator('section.pane textarea')).toBeFocused()
  await termo.run('echo dialog > dialog')
  await termo.expectFile('dialog', 'dialog\n')
})

test('takes its shortcuts away from the program', async ({ termo }) => {
  await termo.addProject()
  const first = await termo.newSession('Shell', 'um')
  for (const name of ['dois', 'três', 'quatro']) await termo.newSession('Shell', name)
  const { page } = termo
  const panes = page.locator('section.pane')
  const focused = async (position: number) => {
    await expect(panes.nth(position - 1)).toHaveAttribute('data-focused', 'true')
    await expect(panes.nth(position - 1).locator('textarea')).toBeFocused()
  }

  await page.keyboard.press('Alt+1')
  await focused(1)
  await termo.run('clear; cat -v > keys')
  await expect.poll(() => termo.screen(first)).not.toContain('clear;')

  for (const position of [2, 3, 4]) {
    await page.keyboard.press('Alt+1')
    await page.keyboard.press(`Alt+${position}`)
    await focused(position)
  }
  await page.keyboard.press('Alt+1')
  await focused(1)

  await page.keyboard.press('Control+Shift+M')
  await expect(panes.filter({ visible: true })).toHaveCount(1)
  await page.keyboard.press('Control+Shift+M')
  await expect(panes.filter({ visible: true })).toHaveCount(4)

  await page.keyboard.press('Control+Shift+T')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('section.pane textarea').first()).toBeFocused()

  await page.keyboard.press('Control+Shift+W')
  await expect(panes).toHaveCount(3)
  await page.getByRole('navigation').getByRole('button', { name: 'um', exact: true }).click()
  await expect(panes).toHaveCount(4)
  await expect(termo.pane('um').locator('textarea')).toBeFocused()

  await termo.run('end')
  await page.keyboard.press('Control+d')
  await termo.expectFile('keys', 'end\n')
})

test('gives the program the size of its pane', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Shell', 'um')
  await termo.newSession('Shell', 'dois')
  await termo.page.keyboard.press('Alt+1')
  const size = async () => {
    const { cols, rows } = (await termo.state()).sessions[0]!
    return { cols, rows }
  }
  const sttySize = async (name: string) => {
    const { cols, rows } = await size()
    await termo.run(`stty size > ${name}`)
    await termo.expectFile(name, `${rows} ${cols}\n`)
  }
  // The engine starts it with 80 columns, before the pane says its size.
  await expect.poll(size).not.toEqual({ cols: 80, rows: 24 })
  const inGrid = await size()
  await sttySize('grid')

  await termo.page.keyboard.press('Control+Shift+M')
  await expect.poll(async () => (await size()).cols).toBeGreaterThan(inGrid.cols * 1.5)
  await sttySize('maximized')

  await termo.page.keyboard.press('Control+Shift+M')
  await expect.poll(size).toEqual(inGrid)
  await sttySize('back')
})

test('renames from the side bar without touching the panes', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Shell', 'um')
  await termo.newSession('Shell', 'dois')
  const { page } = termo
  const sidebar = page.getByRole('navigation')
  await sidebar.getByRole('button', { name: 'um', exact: true }).focus()
  await page.keyboard.press('F2')
  await page.keyboard.type('Servidor')
  await page.keyboard.press('Enter')

  await expect.poll(async () => (await termo.state()).sessions.map(({ title }) => title)).toEqual(['Servidor', 'dois'])
  await expect(page.locator('section.pane .pane-title')).toHaveText(['Servidor', 'dois'])
  await expect(sidebar.getByRole('button', { name: 'Servidor', exact: true })).toBeFocused()
  await expect(page.locator('section.pane')).toHaveCount(2)
})

test('changes places with a pane dragged onto it with the mouse', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Shell', 'um')
  await termo.newSession('Shell', 'dois')
  const { page } = termo
  const bars = page.locator('section.pane .pane-bar')
  const from = (await bars.nth(0).locator('.pane-meta').boundingBox())!
  const to = (await page.locator('section.pane').nth(1).boundingBox())!
  await page.mouse.move(from.x + 20, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 })
  await page.mouse.up()
  await expect(page.locator('section.pane .pane-title')).toHaveText(['dois', 'um'])
  await expect(termo.pane('um').locator('textarea')).toBeFocused()
})
