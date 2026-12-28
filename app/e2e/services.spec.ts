import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import type { TermoApi } from '../src/shared/api'
import { expect, isAlive, pressService, type Termo, test } from './fixtures'

declare const window: { termo: TermoApi }

/** A server on a port that the system chooses, which writes its process id and a line for each start. */
const SERVER = `
const { appendFileSync } = require('node:fs')
appendFileSync('pids', process.pid + '\\n')
const server = require('node:http').createServer((_, response) => response.end('oi'))
server.listen(0, '127.0.0.1', () => console.log('ouvindo em ' + server.address().port))
`

function addServer(termo: Termo): string {
  writeFileSync(termo.file('server.cjs'), SERVER)
  return `"${process.execPath}" server.cjs`
}
const pids = (termo: Termo) => (termo.read('pids') ?? '').trim().split('\n').filter(Boolean).map(Number)

const panel = ({ page }: Termo) => page.getByRole('region', { name: 'Painel' })
const row = (termo: Termo, name: string) => panel(termo).getByRole('article', { name, exact: true })
const log = (termo: Termo) => panel(termo).locator('.log')
const tab = ({ page }: Termo, name: string) =>
  page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name })
const status = (row: Locator, name: string) => expect(row.getByRole('img', { name })).toBeVisible()

async function addService(termo: Termo, name: string, command: string): Promise<void> {
  await panel(termo).getByRole('button', { name: 'Adicionar serviço' }).click()
  const dialog = termo.page.getByRole('dialog')
  await expect(dialog.getByRole('textbox', { name: 'Comando do serviço' })).toBeFocused()
  await termo.page.keyboard.type(command)
  await dialog.getByRole('textbox', { name: 'Nome' }).fill(name)
  await dialog.getByRole('button', { name: 'Criar e iniciar' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(row(termo, name)).toBeVisible()
}

async function menu(termo: Termo, name: string, item: string): Promise<void> {
  await row(termo, name).getByRole('button', { name: `Mais ações de ${name}` }).click()
  await termo.page.getByRole('menuitem', { name: item }).click()
}

test('creates a service from the dialog, and follows it as it runs, stops, starts again and is deleted', async ({
  termo
}) => {
  const { page } = termo
  await termo.addProject()
  const command = addServer(termo)
  await page.getByRole('navigation').getByRole('button', { name: 'Nova sessão', exact: true }).click()
  await page.getByRole('radio', { name: 'Serviço' }).check()
  await page.getByRole('textbox', { name: 'Comando do serviço' }).fill(command)
  await page.getByRole('button', { name: 'Criar e iniciar' }).click()

  // The name comes from the command.
  const pane = termo.pane('server')
  await expect.poll(() => termo.screen(pane)).toContain('ouvindo em ')
  const port = /ouvindo em (\d+)/.exec(await termo.screen(pane))![1]!

  await page.keyboard.press('Control+Shift+L')
  await expect(panel(termo)).toBeFocused()
  const server = row(termo, 'server')
  await status(server, 'Rodando')
  await expect.poll(() => termo.screen(log(termo))).toContain(`ouvindo em ${port}`)
  await expect(server.locator('.service-memory')).toHaveText(/^Memória \d+ MB$/)
  await expect(server.locator('.service-cpu')).toHaveText(/^CPU \d+%$/)
  await termo.app.evaluate(({ shell }) => {
    const state = globalThis as unknown as { opened: string[] }
    state.opened = []
    shell.openExternal = async (url) => void state.opened.push(url)
  })
  await server.getByRole('button', { name: `Abrir a porta ${port} de server no navegador` }).click()
  await expect
    .poll(() => termo.app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened))
    .toEqual([`http://localhost:${port}/`])

  await server.getByRole('button', { name: 'Parar server' }).click()
  await status(server, 'Parado')
  await expect(server).not.toContainText('porta')
  await expect.poll(() => termo.screen(log(termo))).toContain(`ouvindo em ${port}`)
  expect(isAlive(pids(termo)[0]!)).toBe(false)

  const starts = (count: number) => () => expect.poll(() => pids(termo).length, { timeout: 2000 }).toBe(count)
  await pressService(server.getByRole('button', { name: 'Iniciar server', exact: true }), starts(2))
  await status(server, 'Rodando')
  await pressService(server.getByRole('button', { name: 'Reiniciar server' }), starts(3))
  await status(server, 'Rodando')
  await expect.poll(() => isAlive(pids(termo)[1]!)).toBe(false)

  // Its pane went along.
  await tab(termo, 'Terminais').click()
  await expect(pane).toHaveCount(1)
  await expect.poll(() => termo.screen(pane)).toContain('ouvindo em ')
  expect((await termo.state()).sessions).toHaveLength(1)

  await tab(termo, 'Painel').click()
  await menu(termo, 'server', 'Excluir')
  await page.getByRole('dialog').getByRole('button', { name: 'Parar e excluir' }).click()
  await expect(panel(termo)).toContainText('Nenhum serviço neste projeto.')
  expect(await termo.state()).toMatchObject({ services: [], sessions: [] })
  for (const pid of pids(termo)) expect(isAlive(pid)).toBe(false)
})

test('tells that a service failed, and starts it with another command', async ({ termo }) => {
  await termo.addProject()
  await tab(termo, 'Painel').click()
  await addService(termo, 'api', 'echo sem banco; exit 3')
  const api = row(termo, 'api')
  await status(api, 'Falhou')
  await expect(api).toContainText('Falhou, código 3')
  await expect.poll(() => termo.screen(log(termo))).toContain('sem banco')

  await menu(termo, 'api', 'Editar')
  const dialog = termo.page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Comando do serviço' }).fill('echo x >> starts; echo com banco; exec sleep 600')
  await dialog.getByRole('button', { name: 'Salvar' }).click()
  await expect(dialog).toHaveCount(0)
  // With the key held down, for longer than any double click.
  await api.getByRole('button', { name: 'Iniciar api', exact: true }).focus()
  const start = Date.now()
  while (Date.now() - start < 1500) await termo.page.keyboard.down('Enter')
  await termo.page.keyboard.up('Enter')
  await status(api, 'Rodando')
  await expect.poll(() => termo.screen(log(termo))).toContain('com banco')
  await termo.expectFile('starts', 'x\n')
})

test('types nothing in the terminals behind the Painel, nor in the log', async ({ termo }) => {
  const { page } = termo
  await termo.addProject()
  await termo.newSession('Terminal', 'digitado')
  await termo.run('cat -v > typed')
  await termo.pressAtOnce('L', ['a', 'b', 'Enter'])
  await expect(panel(termo)).toBeFocused()
  await addService(termo, 'eco', 'exec cat -v > service-typed')
  await termo.expectFile('service-typed', '')
  await log(termo).locator('textarea').focus()
  await page.keyboard.type('nada')
  await page.keyboard.press('Enter')
  // Tab leaves the log.
  await page.keyboard.press('Tab')
  await expect(log(termo).locator('textarea')).not.toBeFocused()
  await termo.pressAtOnce('L', ['o', 'k', 'Enter'])
  await expect(termo.pane('digitado').locator('textarea')).toBeFocused()
  await page.keyboard.press('Control+d')
  await termo.expectFile('typed', 'ok\n')
  expect(termo.read('service-typed')).toBe('')
})

test('shows many services at a wide and at a narrow size', async ({ termo }) => {
  const { page } = termo
  const shots = process.env['TERMO_SHOTS']
  const shoot = async (name: string) => {
    if (shots) {
      mkdirSync(shots, { recursive: true })
      await page.screenshot({ path: join(shots, `${name}.png`) })
    }
  }
  const resize = (width: number, height: number) =>
    termo.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!), [
      width,
      height
    ])
  await termo.addProject()
  await tab(termo, 'Painel').click()
  await expect(panel(termo)).toContainText('Nenhum serviço')
  await shoot('vazio')
  const command = addServer(termo)
  await addService(termo, 'servidor', command)
  await expect(row(termo, 'servidor')).toContainText('porta')
  await addService(termo, 'falha', 'exit 2')
  await addService(termo, 'um-nome-de-serviço-muito-comprido-mesmo', `sleep 600 # ${'palavra '.repeat(30)}`)
  await page.evaluate(async () => {
    const { value } = (await window.termo.state()) as { value: { projects: { id: string }[] } }
    for (let i = 1; i <= 12; i += 1) {
      await window.termo.addService({ projectId: value.projects[0]!.id, name: `parado-${i}`, command: 'npm run dev' })
    }
  })
  await expect(row(termo, 'parado-12')).toBeAttached()
  await row(termo, 'servidor').getByRole('button', { name: 'servidor', exact: true }).click()
  // Enough samples to draw some bars.
  await expect.poll(() => row(termo, 'servidor').locator('.cpu-bars > span').count()).toBeGreaterThan(2)
  for (const [name, width, height] of [
    ['largo', 1600, 900],
    ['padrao', 1200, 800],
    ['estreito', 800, 600]
  ] as const) {
    await resize(width, height)
    await expect.poll(() => page.evaluate(() => (globalThis as unknown as { innerWidth: number }).innerWidth)).toBe(width)
    await row(termo, 'servidor').scrollIntoViewIfNeeded()
    // Nothing goes out of the side, and every action can be reached.
    const box = (await panel(termo).boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    for (const button of await row(termo, 'servidor').getByRole('button').all()) {
      const place = (await button.boundingBox())!
      expect(place.x + place.width).toBeLessThanOrEqual(width)
    }
    await shoot(name)
    await row(termo, 'parado-12').getByRole('button', { name: 'Iniciar parado-12', exact: true }).scrollIntoViewIfNeeded()
    await expect(row(termo, 'parado-12')).toBeInViewport()
    await log(termo).scrollIntoViewIfNeeded()
    await expect.poll(() => termo.screen(log(termo))).toContain('ouvindo em ')
    await shoot(`${name}-fim`)
  }
  await tab(termo, 'Terminais').click()
  await resize(1200, 800)
  const nav = page.getByRole('navigation')
  await nav.getByRole('button', { name: /^servidor/ }).click()
  await nav.getByRole('button', { name: /^falha/ }).click()
  await expect.poll(() => termo.screen(termo.pane('servidor'))).toContain('ouvindo em ')
  await termo.pane('falha').hover()
  await shoot('terminais')
  await page.getByRole('navigation').getByRole('button', { name: 'Nova sessão', exact: true }).click()
  await page.getByRole('radio', { name: 'Serviço' }).check()
  await shoot('dialogo')
})

test('leaves no process of a service when its project goes on without the app', async ({ termo }) => {
  await termo.addProject()
  await tab(termo, 'Painel').click()
  await addService(termo, 'server', addServer(termo))
  await expect.poll(() => pids(termo).length).toBe(1)
  const [pid] = pids(termo)
  // It is of the engine, not of the window.
  await termo.close()
  await termo.launch()
  await status(termo.page.getByRole('navigation').getByRole('button', { name: /^server/ }), 'Rodando')
  expect(isAlive(pid!)).toBe(true)
  await termo.close()
  await termo.stopEngine()
  await expect.poll(() => isAlive(pid!)).toBe(false)
})
