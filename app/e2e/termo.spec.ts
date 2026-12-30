import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Locator } from '@playwright/test'
import type { TermoApi } from '../src/shared/api'
import { expect, PROMPT, type Termo, test } from './fixtures'

declare const window: {
  termo: TermoApi
  open(url: string): unknown
  location: { href: string }
  marker?: number
  innerWidth: number
  innerHeight: number
  requestAnimationFrame(callback: () => void): number
  FontFace: { prototype: { load(): Promise<unknown> } }
  releaseFonts?: () => void
  clicks?: number
  addEventListener(event: 'pointerdown', listener: () => void, capture: boolean): void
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
  await page.getByRole('navigation').getByRole('button', { name: 'Nova sessão', exact: true }).click()
  await page.getByRole('radio', { name: 'Terminal' }).check()
  await page.getByRole('button', { name: 'Abrir sessão' }).click()
  await expect(page.locator('section.pane textarea')).toBeFocused()
  // What is typed before the shell is ready may be lost, and these rows cannot
  // be read to know when that was: a command that does no harm cut in half is
  // repeated until it runs.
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
  // The replies to the history are dropped, and what is typed waits for its end:
  // an echo of the key shows that it is over.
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
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Claude Code')
  await termo.newSession('Codex')
  await termo.newSession('Terminal', 'dois')
  const panes = termo.page.locator('section.pane .pane-title')
  await expect(panes).toHaveText(['um', 'Claude Code', 'Codex', 'dois'])

  await termo.page.keyboard.press('Alt+3')
  await termo.newSession('Terminal', 'três')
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
  const pane = await termo.newSession('Terminal', 'longa')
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
  // What is pasted is dropped until the history has been processed.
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
  for (const name of ['um', 'dois', 'três']) await termo.newSession('Terminal', name)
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

/** In the focused terminal, a program that gets every key, even those the tty would take, and writes them to `keys`. */
async function recordKeys(termo: Termo, file = 'keys'): Promise<void> {
  await termo.run(`stty raw -echo; echo re''cording; cat -v > ${file}`)
  await expect.poll(() => termo.screen(termo.page.locator('section.pane').last())).toContain('recording')
}

test('takes its shortcuts away from the program', async ({ termo }) => {
  await termo.addProject()
  const first = await termo.newSession('Terminal', 'um')
  for (const name of ['dois', 'três', 'quatro']) await termo.newSession('Terminal', name)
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
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Terminal', 'dois')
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
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Terminal', 'dois')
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
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Terminal', 'dois')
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

test('creates from the menu of a project that is not the current one', async ({ termo }) => {
  await termo.addProject()
  await termo.addProject('outro')
  const { page } = termo
  const opener = page.getByRole('button', { name: 'Nova sessão em projeto' })
  const menu = page.getByRole('menu')

  // Opening with the keyboard and leaving it is back where it was.
  await opener.focus()
  await page.keyboard.press('Enter')
  await expect(menu.getByRole('menuitem')).toHaveText(['Claude Code', 'Codex', 'Terminal', 'Serviço'])
  await expect(menu.getByRole('menuitem', { name: 'Claude Code' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(opener).toBeFocused()

  await opener.click()
  await menu.getByRole('menuitem', { name: 'Terminal' }).click()
  await expect(menu).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'projeto', exact: true })).toBeVisible()
  const pane = termo.pane('Terminal')
  await expect.poll(() => termo.screen(pane)).toContain(PROMPT.trim())
  await expect(pane.locator('textarea')).toBeFocused()
  await termo.run('echo typed > menu')
  await termo.expectFile('menu', 'typed\n')
  expect((await termo.state()).sessions).toMatchObject([{ kind: 'shell', title: 'Terminal', cwd: termo.project }])

  // A click on the terminal closes the menu, and is still a click on it.
  await opener.click()
  await expect(menu).toBeVisible()
  await pane.locator('.xterm-screen').click()
  await expect(menu).toBeHidden()
  await termo.run('echo typed > click')
  await termo.expectFile('click', 'typed\n')

  // As does a click where nothing takes the focus.
  await opener.click()
  await page.locator('.sidebar h2').click()
  await expect(menu).toBeHidden()
  await expect(pane.locator('textarea')).toBeFocused()
})

test('renames with a right click, and from the keyboard', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Terminal', 'dois')
  const { page } = termo
  const session = (name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true })
  const field = page.getByRole('textbox', { name: 'Nome da sessão' })
  const item = page.getByRole('menuitem', { name: 'Renomear' })

  await session('um').click({ button: 'right', position: { x: 60, y: 10 } })
  const row = (await session('um').boundingBox())!
  const menu = (await page.getByRole('menu').boundingBox())!
  expect(Math.abs(menu.x - (row.x + 60))).toBeLessThan(2)
  expect(Math.abs(menu.y - (row.y + 10))).toBeLessThan(2)
  await item.click()
  await expect(field).toBeFocused()
  await page.keyboard.type('Servidor')
  await page.keyboard.press('Enter')
  await expect(session('Servidor')).toBeFocused()

  // The rest of the key that opens the menu or chooses in it does nothing else.
  for (const [open, choose, name] of [
    ['Shift+F10', 'Enter', 'três'],
    ['ContextMenu', 'Space', 'quatro']
  ] as const) {
    await session('dois').or(session('três')).focus()
    await page.keyboard.press(open)
    await expect(item).toBeFocused()
    const row = (await session('dois').or(session('três')).boundingBox())!
    // By the row: below it, or above if it does not fit there.
    const opened = (await page.getByRole('menu').boundingBox())!
    const gap = Math.min(Math.abs(opened.y - (row.y + row.height)), Math.abs(opened.y + opened.height - row.y))
    expect(gap).toBeLessThan(2)
    await page.keyboard.press(choose)
    await expect(field).toBeFocused()
    await page.keyboard.type(name)
    await page.keyboard.press('Enter')
    await expect(session(name)).toBeFocused()
  }
  await expect.poll(async () => (await termo.state()).sessions.map(({ title }) => title)).toEqual(['Servidor', 'quatro'])
  await expect(page.locator('section.pane .pane-title')).toHaveText(['Servidor', 'quatro'])
})

test('keeps the menus inside a small window', async ({ termo }) => {
  const names = Array.from({ length: 12 }, (_, i) => `projeto-${i + 1}`)
  for (const name of names) await termo.addProject(name)
  const { app, page } = termo
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(800, 480))
  const size = () => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  await expect.poll(size).toEqual({ width: 800, height: 480 })
  const menu = page.getByRole('menu')
  // The event of a scroll comes with the next frame, and would close the menu.
  const scrollTo = async (row: Locator) => {
    await row.scrollIntoViewIfNeeded()
    await page.evaluate(
      () => new Promise<void>((done) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => done())))
    )
  }

  // In the last row the menu does not fit below.
  const opener = page.getByRole('button', { name: 'Nova sessão em projeto-12' })
  await scrollTo(opener)
  await opener.click()
  const above = (await menu.boundingBox())!
  expect(above.y + above.height).toBeLessThanOrEqual((await opener.boundingBox())!.y)
  // Nothing is drawn over it, and the side bar does not cut it.
  for (const item of await menu.getByRole('menuitem').all()) await item.click({ trial: true })

  await page.locator('.projects').hover({ position: { x: 5, y: 5 } })
  await page.mouse.wheel(0, -2000)
  await expect(menu).toBeHidden()
  await expect(opener).toBeFocused()
  await expect.poll(() => page.locator('.projects').evaluate((list: { scrollTop: number }) => list.scrollTop)).toBe(0)

  await scrollTo(opener)
  await opener.click()
  await menu.getByRole('menuitem', { name: 'Terminal' }).click()
  const session = page.getByRole('navigation').getByRole('button', { name: 'Terminal', exact: true })
  await scrollTo(session)
  await session.click({ button: 'right' })
  const box = (await menu.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(480)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 600))
  await expect(menu).toBeHidden()
})

/** A command that an agent asks to run, and that takes until `finishDeploy`. */
const DEPLOY = { do: 'run', command: 'sh deploy.sh' } as const

function writeDeploy(termo: Termo, project: string): void {
  writeFileSync(join(termo.root, project, 'deploy.sh'), 'until [ -e deployed ]; do sleep 0.02; done\n')
}

function finishDeploy(termo: Termo, project: string): void {
  writeFileSync(join(termo.root, project, 'deployed'), '')
}

/** With an agent working in `deploy`, of the project `api`, while the person is in `web`. */
async function leaveAgentWorking(termo: Termo): Promise<number> {
  await termo.activateClaude()
  await termo.addProject('api')
  writeDeploy(termo, 'api')
  await termo.newSession('Claude Code', 'deploy')
  const { id } = (await termo.state()).sessions[0]!
  await termo.prompt(id)
  await termo.addProject('web')
  await termo.newSession('Terminal', 'testes')
  return id
}

type Kept = { title: string; body: string; emit(event: string): void }

/** As if the person were in another window. */
async function leaveWindow(termo: Termo): Promise<void> {
  await termo.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.isFocused = () => false
  })
}

const notifications = (termo: Termo) =>
  termo.app.evaluate(() =>
    (globalThis as unknown as { notifications: Kept[] }).notifications.map(({ title, body }) => [title, body])
  )

/** Asks the focused agent for something, about which the engine is told nothing. */
async function expectNoStatus(termo: Termo, title: string, reason: string): Promise<number> {
  await termo.run('oi')
  // A narrow pane breaks the line anywhere.
  const joined = async () => (await termo.screen(termo.pane(title))).replaceAll(/\s/g, '')
  await expect.poll(joined).toContain(`working without hooks: ${reason}`.replaceAll(' ', ''))
  const session = (await termo.state()).sessions.find((session) => session.title === title)!
  expect(session.agent ?? null).toBeNull()
  return session.id
}

test('shows in the side bar that an agent of another project needs the person', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  const { page } = termo
  const sidebar = page.getByRole('navigation')
  const row = sidebar.getByRole('button', { name: /^deploy/ })
  await expect(row).toHaveAccessibleName('deploy Trabalhando')
  // The hooks work: this is what makes the app say that they are active.
  await expect.poll(() => readFileSync(join(termo.root, 'data', 'agents.json'), 'utf8')).toContain('claude')
  termo.cue(agent, DEPLOY)
  await expect(row).toHaveAccessibleName('deploy Não lida Precisa de você')
  await expect(sidebar.getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeVisible()
  await sidebar.getByRole('button', { name: 'Fechar api' }).click()
  await expect(sidebar.getByRole('button', { name: 'api, sessão não lida', exact: true })).toBeVisible()
  await sidebar.getByRole('button', { name: 'Abrir api' }).click()
  // All of it without leaving the other project.
  await expect(page.getByRole('heading', { level: 1, name: 'web' })).toBeVisible()

  await row.click()
  await expect(row).toHaveAccessibleName('deploy Precisa de você')
  await expect(termo.pane('deploy')).toContainText('Precisa de você')
  await expect
    .poll(async () => (await termo.state()).sessions.find(({ id }) => id === agent))
    .toMatchObject({ unread: false, agent: { status: 'needs', detail: 'sh deploy.sh' } })
})

test('tells in the window what the agent of another project needs, and opens it', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  const { page } = termo
  const alerts = page.getByRole('list', { name: 'Notificações' }).getByRole('listitem')
  await expect(alerts).toHaveCount(0)
  termo.cue(agent, DEPLOY)
  await expect(alerts).toHaveText(['Claude Code precisa de vocêapi · deploysh deploy.sh'])
  await alerts.getByRole('button', { name: /^Claude Code precisa de você/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'api' })).toBeVisible()
  await expect(termo.pane('deploy').locator('textarea')).toBeFocused()
  await expect(alerts).toHaveCount(0)
})

test('notifies out of the window, and a click opens the session to answer', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  await leaveWindow(termo)
  termo.cue(agent, DEPLOY)
  await expect.poll(() => notifications(termo)).toEqual([['Claude Code precisa de você', 'api · deploy']])

  await termo.app.evaluate(() => {
    ;(globalThis as unknown as { notifications: Kept[] }).notifications[0]!.emit('click')
  })
  await expect(termo.page.getByRole('heading', { level: 1, name: 'api' })).toBeVisible()
  await expect(termo.pane('deploy').locator('textarea')).toBeFocused()

  // No hook tells about the answer, and the command takes long.
  await expect.poll(() => termo.screen(termo.pane('deploy'))).toContain('allow sh deploy.sh?')
  await termo.page.keyboard.press('Enter')
  await expect.poll(() => termo.agentOf(agent)).toMatchObject({ status: 'working', detail: 'Respondido' })
  await expect.poll(() => termo.screen(termo.pane('deploy'))).toContain('running')
  await expect(termo.page.getByRole('navigation').getByRole('button', { name: /^deploy/ })).toHaveAccessibleName(
    'deploy Trabalhando'
  )

  // Of a page that is not there yet.
  await termo.page.getByRole('navigation').getByRole('button', { name: 'web', exact: true }).click()
  finishDeploy(termo, 'api')
  termo.cue(agent, { do: 'stop' })
  await expect.poll(async () => (await notifications(termo)).at(-1)).toEqual(['Claude Code terminou', 'api · deploy'])
  await termo.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.reload()
    ;(globalThis as unknown as { notifications: Kept[] }).notifications.at(-1)!.emit('click')
  })
  await expect(termo.page.getByRole('heading', { level: 1, name: 'api' })).toBeVisible()
  await expect(termo.pane('deploy')).toBeVisible()
  // As the agent sees them: silent and without errors.
  expect(termo.hooks().filter(({ status, output }) => status !== 0 || output !== '')).toEqual([])
})

test('activates the notices of the agents from a card, and removes them', async ({ termo }) => {
  termo.installWorkingAgents()
  const { page } = termo
  const now = page.getByRole('button', { name: /^Agora/ })
  const claude = termo.card('Claude Code')
  const codex = termo.card('Codex')
  const settings = page.getByRole('dialog', { name: 'Configurações' })
  const plugins = join(termo.root, 'data', 'agent-plugins')

  // Without a project or an agent. Nothing was asked or changed before.
  await expect(now).toBeVisible()
  expect(termo.pluginCalls('claude')).toEqual([])
  await now.click()
  await expect(page.getByText('Nenhum agent aberto.')).toBeVisible()
  await expect(claude).toContainText('~/.claude')
  expect(existsSync(plugins)).toBe(false)
  await termo.addProject()
  await termo.newSession('Claude Code', 'antes')
  await expectNoStatus(termo, 'antes', 'the plugin is not installed')

  await now.click()
  await claude.getByRole('button', { name: 'Ativar' }).click()
  await expect(claude).toContainText('Abra uma sessão nova do Claude Code')
  expect(existsSync(join(plugins, 'claude/termo-status/hooks/hooks.json'))).toBe(true)
  expect(termo.pluginCalls('claude')).toContain('plugin install termo-status@termo')
  await codex.getByRole('button', { name: 'Ativar' }).click()
  await expect(codex).toContainText('Falta aprovar, uma única vez.')
  expect(existsSync(join(plugins, 'codex/termo-status/hooks/hooks.json'))).toBe(true)

  // As the card says to.
  await page.getByRole('navigation').getByRole('button', { name: 'projeto', exact: true }).click()
  const review = await termo.newSession('Codex', 'revisão')
  termo.cue(await expectNoStatus(termo, 'revisão', 'they were not approved'), { do: 'stop' })
  await expect.poll(() => termo.screen(review)).toContain('finished')
  await termo.run('/hooks')
  await expect.poll(() => termo.screen(review)).toContain('hooks approved')
  await now.click()
  await codex.getByRole('button', { name: 'Verificar de novo' }).click()
  await expect(codex).toContainText('Se já aprovou, o status começa no próximo pedido.')

  // The first notice is enough for the card to go.
  await page.getByRole('navigation').getByRole('button', { name: 'projeto', exact: true }).click()
  await termo.newSession('Claude Code', 'deploy')
  const agent = (await termo.state()).sessions.find(({ title }) => title === 'deploy')!.id
  const asked = termo.pluginCalls('claude').length
  await termo.expectStatus(agent, 'idle')
  await termo.prompt(agent)
  await now.click()
  await expect(page.getByText('Nada espera você. Um agent segue trabalhando.')).toBeVisible()
  await expect(codex).toBeVisible()
  await expect(claude).toBeHidden()
  expect(termo.pluginCalls('claude')).toHaveLength(asked)

  await page.getByRole('button', { name: 'Configurações' }).click()
  await expect(settings.getByText('Ativos.')).toBeVisible()
  await settings.getByRole('button', { name: 'Remover: Claude Code' }).click()
  await page.getByRole('dialog', { name: /^Remover os avisos/ }).getByRole('button', { name: 'Remover' }).click()
  await expect(settings.getByRole('button', { name: 'Ativar: Claude Code' })).toBeFocused()
  expect(termo.pluginCalls('claude')).toContain('plugin uninstall termo-status@termo')
  // The session goes on with the hooks it started with.
  termo.cue(agent, { do: 'stop' })
  await expect(page.getByText('Nada espera você.', { exact: true })).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Ativar: Claude Code' })).toBeVisible()
  expect(readFileSync(join(termo.root, 'data', 'agents.json'), 'utf8')).not.toContain('claude')
})

test('installs the services of Codex apart, and keeps the approval of its notices', async ({ termo }) => {
  await termo.activateCodex()
  await termo.addProject()
  const review = await termo.newSession('Codex', 'revisão')
  await termo.run('/hooks')
  await expect.poll(() => termo.screen(review)).toContain('hooks approved')

  const { page } = termo
  const settings = page.getByRole('dialog', { name: 'Configurações' })
  await page.getByRole('button', { name: 'Configurações' }).click()
  await expect(settings.getByText('Precisa dos serviços automáticos.')).toBeVisible()
  await settings.getByRole('switch', { name: 'Serviços automáticos' }).click()
  await settings.getByRole('button', { name: 'Ativar: Serviços pelo Codex' }).click()
  await expect(settings.getByText('Instalado. Vale para sessões novas do Codex.')).toBeVisible()
  expect(termo.pluginCalls('codex')).toContain('plugin add termo-services@termo-services')
  await page.keyboard.press('Escape')

  await termo.newSession('Codex', 'deploy')
  const agent = (await termo.state()).sessions.find(({ title }) => title === 'deploy')!.id
  await termo.prompt(agent)

  await page.getByRole('button', { name: 'Configurações' }).click()
  await settings.getByRole('button', { name: 'Remover: Serviços pelo Codex' }).click()
  await page.getByRole('dialog', { name: /^Remover os serviços/ }).getByRole('button', { name: 'Remover' }).click()
  await expect(settings.getByRole('button', { name: 'Ativar: Serviços pelo Codex' })).toBeFocused()
  await expect(settings.getByText('Ativos.')).toBeVisible()
})

test('takes only its own plugins away', async ({ termo }) => {
  termo.installWorkingAgents()
  // What the person had: a hook of their own, and one of another plugin.
  const greeting = (name: string) => ({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `echo ${name} >> "$HOME/greetings"` }] }] }
  })
  const files: Record<string, string> = {}
  const write = (path: string, value: object) => {
    files[path] = `${JSON.stringify(value)}\n`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, files[path])
  }
  write(join(termo.home, '.claude/settings.json'), { model: 'opus', ...greeting('claude-own') })
  write(join(termo.home, '.codex/hooks.json'), greeting('codex-own'))
  for (const agent of ['claude', 'codex']) {
    const folder = join(termo.home, `other-${agent}`)
    write(join(folder, 'hooks/hooks.json'), greeting(`${agent}-other`))
    writeFileSync(join(termo.home, `state-${agent}`), JSON.stringify({ others: [{ id: 'other@person', folder }] }))
  }
  const greetings = () => {
    const path = join(termo.home, 'greetings')
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
  }

  await termo.activateClaude()
  await termo.activateCodex()
  await termo.addProject()
  await termo.newSession('Claude Code', 'um')
  await termo.newSession('Codex', 'dois')
  await termo.run('/hooks')
  await expect.poll(() => termo.screen(termo.pane('dois'))).toContain('hooks approved')
  const [one, two] = (await termo.state()).sessions
  await termo.prompt(two!.id)
  await termo.expectStatus(one!.id, 'idle')
  const all = ['claude-own', 'claude-other', 'codex-own', 'codex-other']
  expect(greetings()).toEqual(all)

  const { page } = termo
  const settings = page.getByRole('dialog', { name: 'Configurações' })
  await page.getByRole('button', { name: 'Configurações' }).click()
  for (const name of ['Claude Code', 'Codex']) {
    await settings.getByRole('button', { name: `Remover: ${name}` }).click()
    await page.getByRole('dialog', { name: /^Remover os avisos/ }).getByRole('button', { name: 'Remover' }).click()
    await expect(settings.getByRole('button', { name: `Ativar: ${name}` })).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  for (const [path, content] of Object.entries(files)) expect(readFileSync(path, 'utf8'), path).toBe(content)
  for (const agent of ['claude', 'codex']) {
    const left = JSON.parse(readFileSync(join(termo.home, `state-${agent}`), 'utf8'))
    expect(left).toEqual({ others: [{ id: 'other@person', folder: join(termo.home, `other-${agent}`) }] })
  }

  // The rest still runs in new sessions, which have no status.
  await termo.newSession('Claude Code', 'três')
  await termo.run('oi')
  await expect.poll(() => termo.screen(termo.pane('três'))).toContain('working without hooks')
  await termo.newSession('Codex', 'quatro')
  await termo.run('oi')
  await expect.poll(() => termo.screen(termo.pane('quatro'))).toContain('working without hooks')
  expect(greetings()).toEqual([...all, ...all])
  expect((await termo.state()).sessions.slice(2).map(({ agent }) => agent ?? null)).toEqual([null, null])
})

test('opens from Agora a session of another project, with the focus in its terminal', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  const { page } = termo
  await page.getByRole('button', { name: /^Agora/ }).click()
  await expect(page.getByText('Nada espera você. Um agent segue trabalhando.')).toBeVisible()
  // What is typed goes to no terminal, and Tab reaches none.
  await page.locator('.sidebar h2').click()
  await expect(page.locator('.now')).toBeFocused()
  await termo.run('echo typed > hidden')
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Tab')
    await expect(page.locator('textarea:focus')).toHaveCount(0)
  }

  const row = page.getByRole('article', { name: 'deploy' })
  // A row that goes to another group keeps the focus.
  const title = row.getByRole('button', { name: 'deploy', exact: true })
  await title.focus()
  termo.cue(agent, DEPLOY)
  await expect(page.getByText('Uma sessão espera você', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Precisa de você 1' })).toBeVisible()
  await expect(row).toContainText('sh deploy.sh')
  await expect(title).toBeFocused()

  await row.getByRole('button', { name: 'Abrir para responder' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'api' })).toBeVisible()
  await expect(termo.pane('deploy').locator('textarea')).toBeFocused()
  await expect.poll(() => termo.screen(termo.pane('deploy'))).toContain('fake claude ready')
  // Back in the other project, its terminal takes what is typed, and got nothing before.
  await page.getByRole('navigation').getByRole('button', { name: 'web', exact: true }).click()
  await expect(termo.pane('testes').locator('textarea')).toBeFocused()
  await termo.run('echo typed > shown')
  await termo.expectFile('../web/shown', 'typed\n')
  expect(termo.read('../web/hidden')).toBeUndefined()
})

for (const [agent, kind] of [
  ['claude', 'Claude Code'],
  ['codex', 'Codex']
] as const) {
  test(`shows the status of a ${agent} typed in a terminal, until it exits`, async ({ termo }) => {
    await (agent === 'claude' ? termo.activateClaude() : termo.activateCodex())
    await termo.addProject()
    writeDeploy(termo, 'projeto')
    const pane = await termo.newSession('Terminal', 'testes')
    const { id } = (await termo.state()).sessions[0]!
    const row = termo.page.getByRole('navigation').getByRole('button', { name: /^testes/ })
    await expect(row).toHaveAccessibleName('testes')

    await termo.run(agent)
    await expect.poll(() => termo.screen(pane)).toContain(`fake ${agent} ready`)
    if (agent === 'codex') {
      await termo.run('/hooks')
      await expect.poll(() => termo.screen(pane)).toContain('hooks approved')
      // It tells nothing before the first prompt.
      expect((await termo.agentOf(id)) ?? null).toBeNull()
    } else {
      await expect(row).toHaveAccessibleName('testes Parado')
    }
    await termo.prompt(id)
    termo.cue(id, DEPLOY)
    await expect(row).toHaveAccessibleName('testes Precisa de você')
    expect(await termo.agentOf(id)).toMatchObject({ name: agent, detail: 'sh deploy.sh' })
    await expect.poll(() => termo.screen(pane)).toContain('allow sh deploy.sh?')
    await termo.page.keyboard.press(agent === 'codex' ? 'y' : 'Enter')
    await expect.poll(() => termo.agentOf(id)).toMatchObject({ status: 'working', detail: 'Respondido' })
    finishDeploy(termo, 'projeto')
    termo.cue(id, { do: 'stop' })
    await expect(row).toHaveAccessibleName('testes Pronto para revisar')
    await expect.poll(() => termo.screen(pane)).toContain('finished')

    await termo.run('/exit')
    await expect(row).toHaveAccessibleName('testes')
    await termo.expectStatus(id, undefined)
    await termo.run('echo back > back')
    await termo.expectFile('back', 'back\n')
    await termo.page.getByRole('button', { name: /^Agora/ }).click()
    await expect(termo.page.getByText('Nenhum agent aberto.')).toBeVisible()
    // Even once it was seen to work.
    await expect(termo.card(kind)).toBeHidden()
  })
}

test('leaves a terminal in the pane when an agent ends', async ({ termo }) => {
  await termo.activateClaude()
  await termo.activateCodex()
  await termo.addProject()
  for (const kind of ['Claude Code', 'Codex'] as const) {
    const agent = kind === 'Codex' ? 'codex' : 'claude'
    await termo.newSession(kind)
    const { id } = (await termo.state()).sessions.at(-1)!
    await termo.run('/exit')
    await expect
      .poll(async () => (await termo.state()).sessions.at(-1))
      .toMatchObject({ id, kind: 'shell', title: 'Terminal', status: 'running', agent: null })
    // What was there stays, and the keyboard is already in the shell.
    const pane = termo.page.locator('section.pane').last()
    await expect.poll(() => termo.screen(pane)).toContain(`fake ${agent} ready`)
    await expect(pane.locator('textarea')).toBeFocused()
    await termo.run(`pwd > ${agent}-left`)
    await termo.expectFile(`${agent}-left`, `${termo.project}\n`)
  }
  await termo.page.getByRole('button', { name: /^Agora/ }).click()
  await expect(termo.page.getByText('Nenhum agent aberto.')).toBeVisible()
})

test('does not keep the status of an agent that was killed', async ({ termo }) => {
  await termo.activateClaude()
  await termo.addProject()
  const terminal = await termo.newSession('Terminal', 'testes')
  await termo.run('claude')
  await expect.poll(() => termo.screen(terminal)).toContain('fake claude ready')
  const typed = (await termo.state()).sessions[0]!.id
  await termo.prompt(typed)
  await termo.newSession('Claude Code', 'deploy')
  const opened = (await termo.state()).sessions[1]!.id
  await termo.prompt(opened)
  for (const session of [typed, opened]) {
    termo.cue(session, DEPLOY)
    await termo.expectStatus(session, 'needs')
    process.kill(termo.agentPid(session), 'SIGKILL')
  }

  // The terminal is one again. The other ended with an error, and says so.
  const sidebar = termo.page.getByRole('navigation')
  await termo.expectStatus(typed, undefined)
  await termo.expectStatus(opened, 'failed')
  await expect(sidebar.getByRole('button', { name: 'Agora', exact: true })).toBeVisible()
  await termo.page.keyboard.press('Alt+1')
  await expect(sidebar.getByRole('button', { name: /^testes/ })).toHaveAccessibleName('testes')
  await termo.run('echo back > back')
  await termo.expectFile('back', 'back\n')
  // So is the other, once the failure was seen.
  await termo.page.keyboard.press('Alt+2')
  await termo.run('echo again > again')
  await termo.expectFile('again', 'again\n')
  await termo.expectStatus(opened, undefined)
})

test('keeps what the agents were doing while the app is closed', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  const engine = await termo.enginePid()
  const row = () => termo.page.getByRole('navigation').getByRole('button', { name: /^deploy/ })
  termo.cue(agent, DEPLOY)
  await expect(row()).toHaveAccessibleName('deploy Não lida Precisa de você')
  const before = await termo.agentOf(agent)

  await termo.close()
  await termo.launch()

  await expect(termo.page.getByRole('heading', { level: 1, name: 'web' })).toBeVisible()
  await expect(row()).toHaveAccessibleName('deploy Não lida Precisa de você')
  await expect(termo.page.getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeVisible()
  expect(await termo.agentOf(agent)).toEqual(before)
  expect(await termo.enginePid()).toBe(engine)

  // And seen is seen.
  await row().click()
  await expect(row()).toHaveAccessibleName('deploy Precisa de você')
  await termo.page.getByRole('navigation').getByRole('button', { name: 'web', exact: true }).click()
  await termo.close()
  await termo.launch()
  await expect(row()).toHaveAccessibleName('deploy Precisa de você')
})

test('shows a question of an agent until it is answered', async ({ termo }) => {
  await termo.activateClaude()
  await termo.activateCodex()
  await termo.addProject()
  await termo.newSession('Codex', 'revisão')
  await termo.run('/hooks')
  await expect.poll(() => termo.screen(termo.pane('revisão'))).toContain('hooks approved')
  await termo.newSession('Claude Code', 'deploy')
  const sessions = (await termo.state()).sessions
  for (const [index, { id, title }] of sessions.entries()) {
    const pane = termo.pane(title)
    await termo.page.keyboard.press(`Alt+${index + 1}`)
    await expect(pane.locator('textarea')).toBeFocused()
    await termo.prompt(id)
    termo.cue(id, { do: 'ask', question: 'Publicar agora?' })
    await expect.poll(() => termo.agentOf(id)).toMatchObject({ status: 'needs', detail: 'Publicar agora?' })
    await expect(pane).toContainText('Precisa de você')
    await expect.poll(() => termo.screen(pane)).toContain('Publicar agora?')

    // It is the agent that tells: a digit would answer a permission, and this
    // agent takes no notice of it.
    await termo.page.keyboard.press('2')
    expect((await termo.agentOf(id))!.status).toBe('needs')
    await termo.page.keyboard.press('Enter')
    await expect.poll(() => termo.screen(pane)).toContain('answered')
    await termo.expectStatus(id, 'working')
    expect((await termo.agentOf(id))!.detail).toBeNull()
    termo.cue(id, { do: 'stop' })
    await termo.expectStatus(id, 'done')
  }
})

test('searches from a terminal, and types into a session of another project', async ({ termo }) => {
  await termo.addProject('api')
  await termo.newSession('Terminal', 'Migração')
  await termo.addProject('web')
  await termo.newSession('Terminal', 'testes')
  await termo.run('cat -v > keys')
  await termo.expectFile('../web/keys', '')

  const { page } = termo
  const search = page.getByRole('dialog', { name: 'Buscar' })
  const field = search.getByRole('combobox')
  const active = search.getByRole('option', { selected: true })
  await page.keyboard.press('Control+Shift+K')
  await expect(field).toBeFocused()
  await page.keyboard.type('nada disso')
  await expect(search.getByRole('option')).toHaveCount(0)
  await expect(search.getByText('Nada com esse nome.')).toBeVisible()
  // There is nowhere else to go in it.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await page.locator('.search-keys').click()
  await expect(field).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).toBeHidden()
  await expect(termo.pane('testes').locator('textarea')).toBeFocused()

  // In a list that scrolls, the arrows win over a mouse that is still.
  await termo.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(800, 480))
  await page.keyboard.press('Control+Shift+K')
  await search.getByRole('option').nth(3).hover()
  await expect(active).toHaveAttribute('id', (await search.getByRole('option').nth(3).getAttribute('id'))!)
  const count = await search.getByRole('option').count()
  for (let at = 4; at < count; at += 1) await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(/^Atalhos do teclado/)
  await expect(active).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(/^Migração/)
  await expect(active).toBeInViewport({ ratio: 1 })

  await page.keyboard.type('API migracao')
  await expect(active).toHaveText('MigraçãoTerminal · api')
  await page.keyboard.press('Enter')
  await expect(search).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'api', exact: true })).toBeVisible()
  await expect(termo.pane('Migração').locator('textarea')).toBeFocused()
  await expect.poll(() => termo.screen(termo.pane('Migração'))).toContain(PROMPT.trim())
  await termo.run('echo typed > searched')
  await termo.expectFile('../api/searched', 'typed\n')

  // The program in the other one got none of these keys, and still gets its own.
  await page.getByRole('navigation').getByRole('button', { name: 'web', exact: true }).click()
  await expect(termo.pane('testes').locator('textarea')).toBeFocused()
  await page.keyboard.press('Control+k')
  await termo.run('end')
  await page.keyboard.press('Control+d')
  await termo.expectFile('../web/keys', '^Kend\n')
})

test('goes around the sessions that wait, across projects', async ({ termo }) => {
  await termo.activateClaude()
  await termo.addProject('api')
  await termo.newSession('Claude Code', 'deploy')
  await termo.prompt((await termo.state()).sessions[0]!.id)
  await termo.addProject('web')
  await termo.newSession('Claude Code', 'revisão')
  await termo.prompt((await termo.state()).sessions[1]!.id)
  await termo.newSession('Terminal', 'testes')
  const { page } = termo
  const next = () => page.keyboard.press('Control+Shift+J')
  const on = async (project: string, title: string) => {
    await expect(page.getByRole('heading', { level: 1, name: project, exact: true })).toBeVisible()
    await expect(termo.pane(title).locator('textarea')).toBeFocused()
  }

  await next()
  await expect(page.getByRole('status', { name: 'Avisos' })).toHaveText('Nenhuma sessão precisa de você.')
  await on('web', 'testes')

  const [deploy, review] = (await termo.state()).sessions
  for (const { id } of [deploy!, review!]) {
    termo.cue(id, DEPLOY)
    await termo.expectStatus(id, 'needs')
  }
  await expect(page.getByRole('button', { name: 'Agora, 2 sessões precisam de você' })).toBeVisible()
  await next()
  await on('api', 'deploy')
  await next()
  await on('web', 'revisão')
  await next()
  await on('api', 'deploy')
  await next()
  await on('web', 'revisão')
  // From Agora it starts from the one that waits for longer.
  await page.getByRole('button', { name: /^Agora/ }).click()
  await expect(page.locator('.now')).toBeVisible()
  await next()
  await on('api', 'deploy')
})

test('gives a new Codex a process of its own, unless it is turned off', async ({ termo }) => {
  await termo.activateCodex()
  await termo.addProject()
  const { page } = termo
  const own = await termo.newSession('Codex', 'próprio')
  expect(await termo.screen(own)).toContain('fake codex ready --no-daemon')
  await termo.run('/hooks')
  await expect.poll(() => termo.screen(own)).toContain('hooks approved')
  await termo.prompt((await termo.state()).sessions[0]!.id)

  const option = page.getByRole('switch', { name: 'Usar um processo próprio para o Codex' })
  await page.getByRole('button', { name: 'Configurações' }).click()
  await expect(option).toBeChecked()
  await option.click()
  await expect(option).not.toBeChecked()
  // Each one is kept as it is when the other changes.
  await page.getByRole('switch', { name: 'Serviços automáticos' }).click()
  await expect.poll(async () => (await termo.state()).settings).toEqual({ codexOwnProcess: false, autoServices: true })
  await page.keyboard.press('Escape')
  const shared = await termo.newSession('Codex', 'compartilhado')
  expect(await termo.screen(shared)).not.toContain('--no-daemon')
  await expectNoStatus(termo, 'compartilhado', 'they would run in the shared server')

  // Kept from one window to the next.
  await termo.close()
  await termo.launch()
  await termo.page.getByRole('button', { name: 'Configurações' }).click()
  await expect(termo.page.getByRole('switch', { name: 'Serviços automáticos' })).toBeChecked()
  await expect(termo.page.getByRole('switch', { name: 'Usar um processo próprio para o Codex' })).not.toBeChecked()
})

test('leaves the room in a narrow pane to the title', async ({ termo }) => {
  await termo.activateClaude()
  await termo.addProject()
  await termo.newSession('Claude Code', 'deploy')
  const { id } = (await termo.state()).sessions[0]!
  await termo.prompt(id)
  termo.cue(id, { do: 'stop' })
  await termo.expectStatus(id, 'done')
  const status = termo.pane('deploy').locator('.pane-status-name')
  const width = async () => (await status.boundingBox())!.width
  expect(await width()).toBeGreaterThan(50)
  await termo.newSession('Terminal', 'testes')
  await termo.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(800, 480))
  await expect.poll(width).toBe(1)
  await expect(status).toHaveText('Pronto para revisar')
  await expect(termo.pane('deploy').locator('.status-glyph')).toBeVisible()
  const title = termo.pane('deploy').locator('.pane-title')
  expect(await title.evaluate((element: { scrollWidth: number; clientWidth: number }) => element.scrollWidth <= element.clientWidth)).toBe(true)
})

test('tells a program about the focus after a reload, typing nothing', async ({ termo }) => {
  await termo.addProject()
  const pane = await termo.newSession()
  await termo.run(`stty raw -echo; printf '\\033[?1004h'; echo as''ked; dd bs=1 count=9 2>/dev/null | cat -v > focus; printf '\\033[?1004l'; stty sane`)
  await expect.poll(() => termo.screen(pane)).toContain('asked')

  await termo.page.evaluate(() => (window.marker = 1))
  await termo.page.reload()
  expect(await termo.page.evaluate(() => window.marker)).toBeUndefined()
  // In when it asked, out when the page went and in when it was back. The reply
  // to the history would be one more.
  await termo.expectFile('focus', '^[[I^[[O^[[I')

  // Nothing of it reached the shell.
  await termo.run('echo clean > clean')
  await termo.expectFile('clean', 'clean\n')
  await expect.poll(() => termo.screen(pane)).toContain('$ echo clean > clean\n')
  expect(await termo.screen(pane)).not.toMatch(/\^\[|\[[IO]/)
})

/** Whether the project is on screen, with the focus in the terminal of that session. */
async function expectOn(termo: Termo, project: string, title: string): Promise<void> {
  await expect(termo.page.getByRole('heading', { level: 1, name: project, exact: true })).toBeVisible()
  await expect(termo.pane(title).locator('textarea')).toBeFocused()
}

test('opens, visits, renames and closes sessions with the keyboard alone', async ({ termo }) => {
  await termo.activateClaude()
  await termo.addProject('api')
  writeDeploy(termo, 'api')
  await termo.addProject('web')
  const { page } = termo
  const press = (key: string) => page.keyboard.press(`Control+Shift+${key}`)
  const rename = async (name: string) => {
    await press('R')
    await expect(page.getByRole('textbox', { name: 'Nome da sessão' })).toBeFocused()
    await page.keyboard.type(name)
    await page.keyboard.press('Enter')
  }
  // From here on, no mouse.
  await page.evaluate(() => {
    window.clicks = 0
    window.addEventListener('pointerdown', () => void (window.clicks! += 1), true)
  })

  await press('PageUp')
  await expect(page.getByRole('heading', { level: 1, name: 'api', exact: true })).toBeVisible()
  await press('Digit2')
  await expectOn(termo, 'api', 'Claude Code')
  await expect.poll(() => termo.screen(termo.pane('Claude Code'))).toContain('fake claude ready')
  await rename('deploy')
  await expectOn(termo, 'api', 'deploy')
  const agent = (await termo.state()).sessions[0]!.id
  await termo.prompt(agent)

  await press('Digit1')
  await expectOn(termo, 'api', 'Terminal')
  await rename('testes')
  await expectOn(termo, 'api', 'testes')
  await page.keyboard.press('Control+Tab')
  await expectOn(termo, 'api', 'deploy')
  await press('Tab')
  await expectOn(termo, 'api', 'testes')
  await press('ArrowLeft')
  await expectOn(termo, 'api', 'deploy')
  await press('ArrowRight')
  await expectOn(termo, 'api', 'testes')

  await press('PageDown')
  await expect(page.getByRole('heading', { level: 1, name: 'web', exact: true })).toBeVisible()
  await press('Digit1')
  await expectOn(termo, 'web', 'Terminal')
  await rename('servidor')
  await expectOn(termo, 'web', 'servidor')

  // To the agent that waits, and back.
  termo.cue(agent, DEPLOY)
  await expect(page.getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeVisible()
  await press('J')
  await expectOn(termo, 'api', 'deploy')
  await expect.poll(() => termo.screen(termo.pane('deploy'))).toContain('allow sh deploy.sh?')
  await page.keyboard.press('Enter')
  await expect.poll(() => termo.agentOf(agent)).toMatchObject({ status: 'working', detail: 'Respondido' })
  await press('O')
  await expectOn(termo, 'web', 'servidor')
  await expect.poll(() => termo.screen(termo.pane('servidor'))).toContain(PROMPT.trim())
  await termo.run('echo typed > back')
  await termo.expectFile('../web/back', 'typed\n')

  const confirmation = page.getByRole('dialog', { name: 'Encerrar servidor? O processo será finalizado.' })
  const titles = async () => (await termo.state()).sessions.map(({ title }) => title)
  await press('Q')
  // Enter alone does not end it.
  await expect(confirmation.getByRole('button', { name: 'Cancelar' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(confirmation).toBeHidden()
  await expectOn(termo, 'web', 'servidor')
  expect(await titles()).toEqual(['deploy', 'testes', 'servidor'])
  await press('Q')
  await expect(confirmation.getByRole('button', { name: 'Cancelar' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(confirmation.getByRole('button', { name: 'Encerrar' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(titles).toEqual(['deploy', 'testes'])
  await expect(page.locator('section.pane')).toHaveCount(0)
  // With no pane left, the keys still work.
  await press('O')
  await expectOn(termo, 'api', 'deploy')
  expect(await page.evaluate(() => window.clicks)).toBe(0)
})

test('separates the projects by area, hides no agent, and keeps the areas with a new engine', async ({ termo }) => {
  const agent = await leaveAgentWorking(termo)
  const selector = (area: string) => termo.page.getByRole('button', { name: `Área: ${area}`, exact: true })
  const menu = () => termo.page.getByRole('menu', { name: 'Áreas' })
  const shown = () => termo.page.locator('.projects .project-name .name')
  const create = async (name: string, project: string) => {
    const { page } = termo
    await page.keyboard.press('Control+Shift+S')
    await menu().getByRole('menuitem', { name: 'Nova área' }).click()
    const dialog = page.getByRole('dialog', { name: 'Nova área' })
    await expect(dialog.getByRole('textbox', { name: 'Nome' })).toBeFocused()
    await page.keyboard.type(name)
    await dialog.getByRole('checkbox', { name: project }).check()
    await dialog.getByRole('button', { name: 'Criar área' }).click()
    await expect(dialog).toBeHidden()
    await expect(selector(name)).toBeVisible()
    await expect(shown()).toHaveText([project])
  }
  await expect(selector('Todas as áreas')).toBeVisible()
  await create('Trabalho', 'api')
  await expectOn(termo, 'api', 'deploy')
  await create('Pessoal', 'web')
  await expectOn(termo, 'web', 'testes')

  // The agent is in the area that is not on screen.
  termo.cue(agent, DEPLOY)
  const { page } = termo
  const alerts = page.getByRole('list', { name: 'Notificações' }).getByRole('listitem')
  await expect(alerts).toHaveText(['Claude Code precisa de vocêapi · deploysh deploy.sh'])
  await expect(shown()).toHaveText(['web'])
  await page.getByRole('button', { name: 'Agora, 1 sessão precisa de você' }).click()
  await expect(page.getByText('1 sessão espera você em outra área')).toBeVisible()
  await expect(page.getByRole('article', { name: 'deploy' })).toHaveCount(0)
  // Also in Agora, which leaves room for it, in the smallest window too.
  await expect(alerts).toHaveText(['Claude Code precisa de vocêapi · deploysh deploy.sh'])
  await expect(page.getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeFocused()
  for (const [width, height] of [[1440, 900], [800, 480]] as const) {
    await termo.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(...size), [width, height] as [number, number])
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
    const [now, alert] = [(await page.locator('.now').boundingBox())!, (await alerts.boundingBox())!]
    expect(alert.y).toBeGreaterThanOrEqual(now.y + now.height)
    expect(alert.y + alert.height).toBeLessThanOrEqual(height)
  }
  await page.keyboard.press('Control+Shift+A')
  await alerts.getByRole('button', { name: /^Claude Code precisa de você/ }).click()
  await expectOn(termo, 'api', 'deploy')
  await expect(selector('Trabalho')).toBeVisible()
  await expect(shown()).toHaveText(['api'])

  // The Enter that chooses the pencil, held down, does not answer the dialog.
  await page.keyboard.press('Control+Shift+S')
  await expect(menu().getByRole('menuitemradio', { checked: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  for (let times = 0; times < 5; times += 1) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  const editing = page.getByRole('dialog', { name: 'Editar área' })
  await expect(editing.getByRole('textbox', { name: 'Nome' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editing).toBeHidden()

  const { projects } = await termo.state()
  expect(projects.map(({ name, area }) => [name, area])).toEqual([
    ['api', 'Trabalho'],
    ['web', 'Pessoal']
  ])
  const engine = await termo.enginePid()
  await termo.stopEngine()
  const banner = page.getByRole('alert').filter({ hasText: 'O motor parou' })
  await banner.getByRole('button', { name: 'Reiniciar motor' }).click()
  await expect(banner).toBeHidden()
  expect(await termo.enginePid()).not.toBe(engine)
  const expectTheSame = async () => {
    await expect(selector('Trabalho')).toBeVisible()
    await expect(shown()).toHaveText(['api'])
    await expect(termo.page.getByRole('heading', { level: 1, name: 'api', exact: true })).toBeVisible()
    expect((await termo.state()).projects).toEqual(projects)
  }
  await expectTheSame()

  // Nor does it depend on the window that was open.
  await termo.close()
  await termo.stopEngine()
  await termo.launch()
  await expectTheSame()
  await termo.page.keyboard.press('Control+Shift+S')
  await expect(menu().getByRole('menuitemradio')).toHaveText(['Todas as áreas2', 'Pessoal1', 'Trabalho1'])
  await expect(menu().getByRole('menuitemradio', { checked: true })).toHaveText('Trabalho1')
  await menu().getByRole('menuitemradio', { name: 'Pessoal, 1 projeto' }).click()
  await expect(shown()).toHaveText(['web'])
  await expect(termo.page.getByRole('heading', { level: 1, name: 'web', exact: true })).toBeVisible()
  await termo.page.keyboard.press('Control+Shift+S')
  await menu().getByRole('menuitemradio', { name: 'Todas as áreas, 2 projetos' }).click()
  await expect(shown()).toHaveText(['api', 'web'])
})

test('types nothing with the new shortcuts, and leaves the keys without Shift to the program', async ({ termo }) => {
  await termo.addProject('outro')
  await termo.addProject()
  await termo.newSession('Terminal', 'um')
  await recordKeys(termo)
  const { page } = termo
  const press = (key: string) => page.keyboard.press(`Control+Shift+${key}`)
  const on = (title: string) => expectOn(termo, 'projeto', title)

  // Each is seen to do something, and then left.
  const opened = {
    Slash: page.getByRole('dialog', { name: 'Atalhos', exact: true }),
    Comma: page.getByRole('dialog', { name: 'Configurações' }),
    Q: page.getByRole('dialog', { name: /^Encerrar um\?/ }),
    S: page.getByRole('menu', { name: 'Áreas' }),
    R: page.getByRole('textbox', { name: 'Nome da sessão' })
  }
  for (const [key, place] of Object.entries(opened)) {
    await press(key)
    await expect(place, key).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(place, key).toBeHidden()
    await on('um')
  }
  await press('A')
  await expect(page.locator('.now')).toBeVisible()
  await press('A')
  await on('um')
  await press('PageUp')
  await expect(page.getByRole('heading', { level: 1, name: 'outro', exact: true })).toBeVisible()
  await press('PageDown')
  await on('um')

  // Input waits until the terminal is attached again.
  await expect
    .poll(async () => {
      await page.keyboard.type('.')
      return termo.read('keys')
    })
    .toMatch(/\.$/)

  await press('Digit2')
  await on('Claude Code')
  await expect.poll(() => termo.screen(termo.pane('Claude Code'))).toContain('fake claude ready')
  await press('Digit3')
  await on('Codex')
  await expect.poll(() => termo.screen(termo.pane('Codex'))).toContain('fake codex ready')
  await press('Digit1')
  await on('Terminal')
  await expect.poll(() => termo.screen(termo.pane('Terminal'))).toContain(PROMPT.trim())
  // Around the four panes, in every direction, and then around the sessions.
  for (const [key, title] of [
    ['Control+Shift+ArrowUp', 'Claude Code'],
    ['Control+Shift+ArrowLeft', 'um'],
    ['Control+Shift+ArrowDown', 'Codex'],
    ['Control+Shift+ArrowRight', 'Terminal'],
    ['Control+Tab', 'um'],
    ['Control+Shift+Tab', 'Terminal'],
    ['Control+Shift+Tab', 'Codex'],
    ['Control+Shift+Tab', 'Claude Code'],
    ['Control+Shift+Tab', 'um'],
    ['Control+Shift+O', 'Claude Code'],
    ['Control+Shift+O', 'um']
  ] as const) {
    await page.keyboard.press(key)
    await on(title)
  }
  // Without a pane on that side, not even then.
  await press('ArrowUp')
  await press('ArrowLeft')
  await on('um')
  for (const key of ['q', 'r', 'o', 'a', 's']) await page.keyboard.press(`Control+${key}`)
  await expect.poll(() => termo.read('keys')).toMatch(/\^S$/)
  expect(termo.read('keys')).toMatch(/^\.+\^Q\^R\^O\^A\^S$/)
  // Nor did the others get anything before this.
  for (const [position, agent] of [
    [2, 'claude'],
    [3, 'codex']
  ] as const) {
    await page.keyboard.press(`Alt+${position}`)
    await on(position === 2 ? 'Claude Code' : 'Codex')
    await page.keyboard.type('.')
    await expect.poll(() => readFileSync(join(termo.home, `${agent}-input`), 'utf8')).toBe('.')
  }
  await page.keyboard.press('Alt+4')
  await on('Terminal')
  // Short, for a narrow pane not to break the line.
  await termo.run('echo ok > ok')
  await termo.expectFile('ok', 'ok\n')
  await expect.poll(() => termo.screen(termo.pane('Terminal'))).toMatch(/^ready\$ echo ok > ok\nready\$\n*$/)
})

test('gives what is typed right after a shortcut to what it opens', async ({ termo }) => {
  await termo.addProject()
  const pane = await termo.newSession('Terminal', 'um')
  await recordKeys(termo)
  const { page } = termo
  const terminal = pane.locator('textarea')

  await termo.pressAtOnce('S', ['Down', 'Enter'])
  const dialog = page.getByRole('dialog', { name: 'Nova área' })
  await expect(dialog.getByRole('textbox', { name: 'Nome' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(terminal).toBeFocused()

  await termo.pressAtOnce('R', [...'servidor', 'Enter'])
  await expect(page.locator('section.pane .pane-title')).toHaveText('servidor')
  await expect(termo.pane('servidor').locator('textarea')).toBeFocused()

  // The terminal takes the keys again, and had none of the others.
  await page.keyboard.type('.')
  await expect.poll(() => termo.read('keys')).toMatch(/\.$/)
  expect(termo.read('keys')).toBe('.')
})

test('gives what is typed right after a switch to the session it brings in, and nothing to the one before', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Terminal', 'um')
  await recordKeys(termo, 'um')
  await termo.newSession('Terminal', 'dois')
  await recordKeys(termo, 'dois')
  const { page } = termo
  const terminal = (title: string) => termo.pane(title).locator('textarea')

  let typed = ''
  for (const [shortcut, modifiers, keys] of [
    ['Tab', ['control'], 'abc'],
    ['O', ['control', 'shift'], 'def']
  ] as const) {
    // Out of the grid, where it has no terminal.
    await page.keyboard.press('Control+Shift+W')
    await expect(page.locator('section.pane')).toHaveCount(1)
    await expect(terminal('um')).toBeFocused()
    await termo.pressAtOnce(shortcut, [...keys], [...modifiers])
    await expect(terminal('dois')).toBeFocused()
    typed += keys
    await expect.poll(() => termo.read('dois'), { message: shortcut }).toBe(typed)
    expect(termo.read('um'), shortcut).toBe('')
  }
  // From another project, whose terminals all leave.
  await termo.addProject('outro')
  await termo.newSession('Terminal', 'três')
  await recordKeys(termo, 'tres')
  await termo.pressAtOnce('O', [...'ghi'])
  await expect.poll(() => termo.read('dois')).toBe('abcdefghi')
  expect(termo.read('../outro/tres')).toBe('')

  // One that is still to be created: what is typed until then goes nowhere.
  await termo.pressAtOnce('2', [...'xyz'])
  await expectOn(termo, 'projeto', 'Claude Code')
  await expect.poll(() => termo.screen(termo.pane('Claude Code'))).toContain('fake claude ready')

  for (const [position, title, before] of [
    [1, 'um', ''],
    [2, 'dois', 'abcdefghi']
  ] as const) {
    await page.keyboard.press(`Alt+${position}`)
    await expect(terminal(title)).toBeFocused()
    await page.keyboard.type('.')
    await expect.poll(() => termo.read(title)).toBe(`${before}.`)
  }
})
