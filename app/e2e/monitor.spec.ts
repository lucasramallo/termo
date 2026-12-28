// The Monitor with a real engine: what it measures, the limits that the agents
// tell, and the services.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, pressService, type Termo, test } from './fixtures'

const HOUR = 3600_000
const SERVER = `
require('node:http').createServer((_, response) => response.end('oi')).listen(0, '127.0.0.1')
`

const monitor = ({ page }: Termo) => page.getByRole('region', { name: 'Monitor' })
const card = (termo: Termo, name: string) => monitor(termo).getByRole('region', { name })
const limitsOf = (termo: Termo, name: string) => card(termo, 'Limites dos agents').getByRole('group', { name })
const item = ({ page }: Termo) => page.getByRole('navigation').getByRole('button', { name: /^Monitor/ })

/** As the plugin does, from the session of the focused terminal, until it is seen: a report may be lost, by design. */
async function tellLimits(termo: Termo, list: object[]): Promise<void> {
  writeFileSync(join(termo.home, 'list'), JSON.stringify(list))
  await expect
    .poll(async () => {
      await termo.run('"$TERMO_HOOK" limits claude < ~/list')
      return (await termo.state()).limits?.[0]?.windows.length
    })
    .toBe(list.length)
}

async function addService(termo: Termo, name: string, command: string): Promise<void> {
  const { page } = termo
  await page.getByRole('navigation').getByRole('button', { name: 'Nova sessão', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'Serviço' }).check()
  await dialog.getByRole('textbox', { name: 'Comando do serviço' }).fill(command)
  await dialog.getByRole('textbox', { name: 'Nome' }).fill(name)
  await dialog.getByRole('button', { name: 'Criar e iniciar' }).click()
  await expect(termo.pane(name)).toBeVisible()
}

/** With `TERMO_SHOTS`, keeps a picture at each size. */
async function shoot(termo: Termo, name: string): Promise<void> {
  const shots = process.env['TERMO_SHOTS']
  if (shots) mkdirSync(shots, { recursive: true })
  for (const [size, width, height] of [
    ['largo', 1600, 900],
    ['padrao', 1200, 800],
    ['estreito', 800, 600]
  ] as const) {
    await termo.app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!),
      [width, height]
    )
    await expect
      .poll(() => termo.page.evaluate(() => (globalThis as unknown as { innerWidth: number }).innerWidth))
      .toBe(width)
    // Nothing goes out of the side.
    const overflow = await monitor(termo).evaluate((page) => page.scrollWidth - page.clientWidth)
    expect(overflow).toBe(0)
    const inside = (await card(termo, 'Serviços').boundingBox())!
    for (const button of await card(termo, 'Serviços').getByRole('button').all()) {
      const place = (await button.boundingBox())!
      expect(place.x + place.width).toBeLessThanOrEqual(inside.x + inside.width)
    }
    if (!shots) continue
    await termo.page.screenshot({ path: join(shots, `monitor-${name}-${size}.png`) })
  }
}

test('shows the machine, the limits of both agents and the services', async ({ termo }) => {
  test.slow()
  await termo.addProject()
  await termo.activateCodex()
  const resetsAt = (hours: number) => Math.floor((Date.now() + hours * HOUR) / 1000)
  const primary = { usedPercent: 22, windowDurationMins: 10079, resetsAt: resetsAt(80) }
  termo.behave({ trust: 'by-hand', limits: { result: { rateLimits: { primary, secondary: null } } } })
  // Codex is asked when the app opens, and then once a minute at most.
  await termo.close()
  await termo.launch()
  const { page } = termo
  await expect(item(termo)).toBeVisible()
  await expect(item(termo).locator('.badge')).toHaveCount(0)

  await termo.newSession()
  await tellLimits(termo, [
    { kind: 'five_hour', percentUsed: 83, resetsAt: new Date(Date.now() + 2 * HOUR).toISOString() },
    { kind: 'seven_day', percentUsed: 41, resetsAt: new Date(Date.now() + 240 * HOUR).toISOString() }
  ])
  await expect(item(termo)).toHaveAccessibleName('Monitor, limite do Claude Code em 83%')
  await expect(item(termo).locator('.badge')).toHaveAttribute('data-level', 'high')

  writeFileSync(termo.file('server.cjs'), SERVER)
  await addService(termo, 'servidor', `"${process.execPath}" server.cjs`)
  await addService(termo, 'falha', 'exit 2')

  await page.keyboard.press('Control+Shift+G')
  await expect(monitor(termo)).toBeFocused()
  await expect(card(termo, 'Esta máquina')).toContainText(/CPU\d+%Memória[\d,]+ de [\d,]+ GB/)
  const claude = limitsOf(termo, 'Claude Code').getByRole('listitem')
  await expect(claude).toHaveText([/^5 horas83%renova (às|amanhã,) \d\d:\d\d$/, /^Semana41%renova em \d\d\/\d\d$/])
  await expect(limitsOf(termo, 'Codex').getByRole('listitem')).toHaveText([/^Semana22%renova \S+ \d\d:\d\d$/])

  const server = card(termo, 'Serviços').getByRole('row').filter({ hasText: 'servidor' })
  await expect(server.getByRole('img', { name: 'Rodando' })).toBeVisible()
  await expect(server.getByRole('button', { name: /^Abrir a porta \d+ de servidor/ })).toHaveText(/^\d+$/)
  await expect(server).toContainText(/\d+ MB/)
  await expect(server.locator('.cpu-bars > span').nth(2)).toBeAttached()
  await expect(card(termo, 'Serviços').getByRole('img', { name: 'Falhou' })).toBeVisible()
  await shoot(termo, 'com-dados')

  // The second click does not undo the first.
  const failing = card(termo, 'Serviços').getByRole('row').filter({ hasText: 'falha' })
  await expect(failing.getByRole('button', { name: 'Reiniciar falha' })).toHaveCount(0)
  const before = (await termo.state()).sessions.find(({ title }) => title === 'servidor')!.id
  await server.getByRole('button', { name: 'Reiniciar servidor' }).dblclick()
  await expect
    .poll(async () => (await termo.state()).sessions.find(({ title }) => title === 'servidor')?.id ?? before)
    .toBeGreaterThan(before)
  await expect(server.getByRole('img', { name: 'Rodando' })).toBeVisible()
  await pressService(server.getByRole('button', { name: 'Parar servidor' }), () =>
    expect(server.getByRole('img', { name: 'Parado' })).toBeVisible({ timeout: 2000 })
  )
  await pressService(server.getByRole('button', { name: 'Iniciar servidor', exact: true }), () =>
    expect(server.getByRole('img', { name: 'Rodando' })).toBeVisible({ timeout: 2000 })
  )
  await expect(server.getByRole('button', { name: /^Abrir a porta \d+ de servidor/ })).toBeVisible()
  await server.getByRole('button', { name: 'servidor', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Painel' })).toContainText('Logs de servidor')

  // Another report, now near the end.
  await page.keyboard.press('Control+Shift+L')
  await page.getByRole('navigation').getByRole('button', { name: /^Terminal/ }).click()
  await tellLimits(termo, [
    { kind: 'five_hour', percentUsed: 97, resetsAt: new Date(Date.now() + 3 * HOUR).toISOString() },
    { kind: 'seven_day', percentUsed: 41, resetsAt: new Date(Date.now() + 240 * HOUR).toISOString() }
  ])
  await expect(item(termo).locator('.badge')).toHaveText('97%')
  await expect(item(termo).locator('.badge')).toHaveAttribute('data-level', 'critical')

  // Without the notices the limits of Codex are gone at once.
  await item(termo).click()
  await expect(limitsOf(termo, 'Codex').getByRole('listitem')).toHaveCount(1)
  await page.getByRole('button', { name: 'Configurações' }).click()
  await page.getByRole('dialog', { name: 'Configurações' }).getByRole('button', { name: 'Remover: Codex' }).click()
  await page.getByRole('dialog', { name: /^Remover os avisos/ }).getByRole('button', { name: 'Remover' }).click()
  await expect(limitsOf(termo, 'Codex')).toContainText('Ative os avisos do Codex')
  await expect(limitsOf(termo, 'Codex').getByRole('listitem')).toHaveCount(0)
})

test('takes the signal away by itself when the limit renews', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  // Long enough to be seen on a busy computer.
  const list = [{ kind: 'five_hour', percentUsed: 96, resetsAt: new Date(Date.now() + 12_000).toISOString() }]
  await tellLimits(termo, list)
  await expect(item(termo)).toHaveAccessibleName('Monitor, limite do Claude Code em 96%')
  await expect(item(termo)).toHaveAccessibleName('Monitor', { timeout: 20_000 })
  await item(termo).click()
  await expect(limitsOf(termo, 'Claude Code')).toContainText('O limite já renovou')
})

test('says why there is nothing to show, and types nothing in the terminal behind', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  await termo.run('cat -v > typed')
  await termo.pressAtOnce('G', ['a', 'b', 'Enter'])
  await expect(monitor(termo)).toBeFocused()
  await expect(limitsOf(termo, 'Claude Code')).toContainText('Ative os avisos do Claude Code')
  await expect(limitsOf(termo, 'Codex')).toContainText('Ative os avisos do Codex')
  await expect(card(termo, 'Serviços')).toContainText('Nenhum serviço.')
  await expect(card(termo, 'Esta máquina')).toContainText('GB')
  await shoot(termo, 'sem-dados')
  await termo.pressAtOnce('G', ['o', 'k', 'Enter'])
  await expect(termo.page.locator('section.pane textarea')).toBeFocused()
  await termo.page.keyboard.press('Control+d')
  await termo.expectFile('typed', 'ok\n')
})
