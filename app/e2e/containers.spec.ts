// The containers of Docker Compose with a real engine and a `docker` that only
// reads files: no test can reach the one of whoever runs them.

import { copyFileSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { TermoApi } from '../src/shared/api'
import { otherBuild } from '../src/main/test-support/engine'
import { atEachSize, expect, isAlive, pressService, type Termo, Termo as App, test } from './fixtures'

declare const window: { termo: TermoApi }

const panel = ({ page }: Termo) => page.getByRole('region', { name: 'Painel' })
const row = (termo: Termo, name: string) => panel(termo).getByRole('article', { name, exact: true })
const log = (termo: Termo) => panel(termo).locator('.log')
const toast = ({ page }: Termo) => page.getByRole('status', { name: 'Avisos' })

async function turn(termo: Termo, on: boolean): Promise<void> {
  const { page } = termo
  await page.getByRole('button', { name: 'Configurações' }).click()
  const option = page.getByRole('switch', { name: 'Serviços automáticos' })
  await expect(option).toBeChecked({ checked: !on })
  await option.click()
  await expect.poll(async () => (await termo.state()).settings?.autoServices).toBe(on)
  await page.keyboard.press('Escape')
}

async function openPanel(termo: Termo): Promise<void> {
  await termo.page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Painel' }).click()
  await expect(panel(termo)).toBeVisible()
}

const showsState = (termo: Termo, name: string, state: string) =>
  expect(row(termo, name).getByRole('img', { name: state, exact: true })).toBeVisible()

test('shows the containers only when it is turned on, and follows one as it stops and starts', async ({ termo }) => {
  const { docker, page } = termo
  docker.set([{ service: 'postgres', folder: termo.project, port: 5433, health: 'healthy', cpu: 12.3 }])
  await termo.addProject()
  await openPanel(termo)
  await expect(panel(termo)).toContainText('Nenhum serviço neste projeto.')
  expect(docker.calls('')).toEqual([''])

  await turn(termo, true)
  const postgres = row(termo, 'postgres')
  await showsState(termo, 'postgres', 'Rodando')
  await expect(postgres.locator('.service-cpu')).toHaveText('CPU 12%', { timeout: 15_000 })
  await expect(postgres.locator('.service-memory')).toHaveText('Memória 64 MB')
  await termo.app.evaluate(({ shell }) => {
    const state = globalThis as unknown as { opened: string[] }
    state.opened = []
    shell.openExternal = async (url) => void state.opened.push(url)
  })
  await postgres.getByRole('button', { name: 'Abrir a porta 5433 de postgres no navegador' }).click()
  await expect
    .poll(() => termo.app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened))
    .toEqual(['http://localhost:5433/'])
  // The only one there is, so its log is already there.
  await expect.poll(() => termo.screen(log(termo))).toContain('postgres pronto')

  docker.write('slow')
  await postgres.getByRole('button', { name: 'Parar postgres' }).click()
  await showsState(termo, 'postgres', 'Parando')
  await expect(postgres.getByRole('button', { name: 'Parar postgres' })).toHaveAttribute('aria-disabled', 'true')
  docker.remove('slow')
  await showsState(termo, 'postgres', 'Parado')
  await expect(log(termo)).toContainText('O contêiner parou, e os logs terminam aqui.')
  await expect.poll(() => termo.screen(log(termo))).toContain('postgres pronto')
  // It ended once, and is not asked for again.
  expect(docker.calls('logs')).toHaveLength(1)

  docker.write('refuse', 'Error response from daemon: port is already allocated\n')
  await pressService(postgres.getByRole('button', { name: 'Iniciar postgres' }), () =>
    expect(toast(termo)).toContainText('port is already allocated', { timeout: 2000 })
  )
  docker.remove('refuse')
  await pressService(postgres.getByRole('button', { name: 'Iniciar postgres' }), () =>
    expect(postgres.getByRole('img', { name: 'Rodando' })).toBeVisible({ timeout: 2000 })
  )
  await expect(log(termo)).not.toContainText('O contêiner parou')
  await expect.poll(() => docker.calls('logs').length).toBe(2)
  await expect.poll(() => termo.screen(log(termo))).toContain('postgres pronto')

  await pressService(postgres.getByRole('button', { name: 'Reiniciar postgres' }), () =>
    expect.poll(() => docker.calls('restart').length, { timeout: 2000 }).toBe(1)
  )
  await expect.poll(() => docker.calls('logs').length).toBe(3)
  await showsState(termo, 'postgres', 'Rodando')
  expect((await termo.state()).sessions).toEqual([])

  // It goes away without being stopped.
  await turn(termo, false)
  await expect(panel(termo)).toContainText('Nenhum serviço neste projeto.')
  expect(docker.calls('stop')).toHaveLength(1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('goes from one log to another, and through Docker stopping', async ({ termo }) => {
  const { docker, page } = termo
  docker.set(['db', 'cache', 'fila'].map((service) => ({ service, folder: termo.project })))
  await termo.addProject()
  await openPanel(termo)
  await turn(termo, true)
  const choose = (name: string) => row(termo, name).getByRole('button', { name, exact: true }).click()
  for (const name of ['db', 'cache', 'fila', 'db', 'cache']) await choose(name)
  await expect(log(termo)).toContainText('Logs de cache')
  await expect.poll(() => termo.screen(log(termo))).toMatch(/^cache pronto\s*$/)

  // Away and back.
  await choose('fila')
  await page.getByRole('button', { name: /^Agora/ }).click()
  await page.getByRole('navigation').getByRole('button', { name: 'projeto', exact: true }).click()
  await expect.poll(() => termo.screen(log(termo))).toMatch(/^fila pronto\s*$/)

  docker.write('down', 'Cannot connect to the Docker daemon.\n')
  await expect(panel(termo)).toContainText('Nenhum serviço neste projeto.')
  await expect(log(termo)).toHaveCount(0)
  docker.remove('down')
  await expect.poll(() => termo.screen(log(termo))).toMatch(/^fila pronto\s*$/)
  await expect(toast(termo)).toHaveText('')
})

test('keeps the log on screen when another engine takes the place of this one', async () => {
  test.skip(process.platform !== 'linux', 'only Linux replaces the engine')
  const source = process.env['TERMO_DAEMON_BIN'] ?? join(import.meta.dirname, '../../target/debug/termod')
  const termo = new App()
  try {
    // A file of its own, that the test can change.
    const engine = join(termo.root, 'termod')
    copyFileSync(source, engine)
    termo.env['TERMO_DAEMON_BIN'] = engine
    termo.docker.set([{ service: 'db', folder: termo.project }])
    await termo.launch()
    await termo.addProject()
    await turn(termo, true)
    // With a session it stays there without the window.
    await termo.newSession()
    await termo.close()
    otherBuild(`${engine}.new`)
    renameSync(`${engine}.new`, engine)
    await termo.launch()
    await openPanel(termo)
    await expect.poll(() => termo.screen(log(termo))).toContain('db pronto')
    const pid = (await termo.enginePid())!
    const notice = termo.page.getByRole('group', { name: 'Atualização' })
    await notice.getByRole('button', { name: 'Reiniciar para atualizar' }).click()
    await expect(notice).toBeHidden()
    expect([await termo.enginePid(), isAlive(pid)]).toEqual([pid, true])

    // The same one goes on, and ends as any other.
    await expect.poll(() => termo.screen(log(termo))).toMatch(/^db pronto\s*$/)
    expect(termo.docker.calls('logs')).toHaveLength(1)
    await row(termo, 'db').getByRole('button', { name: 'Parar db' }).click()
    await showsState(termo, 'db', 'Parado')
    await expect(log(termo)).toContainText('O contêiner parou')
  } finally {
    await termo.dispose()
  }
})

test('fits containers and services with long names at every size', async ({ termo }) => {
  test.slow()
  const { docker, page } = termo
  const infra = join(termo.project, 'infraestrutura')
  mkdirSync(infra)
  const long = 'um-contêiner-de-nome-muito-comprido-mesmo'
  docker.set([
    { service: 'postgres', folder: termo.project, port: 5432, health: 'healthy', cpu: 104 },
    { service: long, folder: infra, composeProject: 'uma-infraestrutura-compartilhada', health: 'unhealthy', port: 15432, cpu: 31 },
    { service: 'migrations', folder: termo.project, status: 'running' },
    { service: 'elasticsearch', folder: termo.project, health: 'starting', port: 9200 },
    { service: 'redis', folder: termo.project, status: 'paused', port: 6379 },
    { service: 'kafka', folder: termo.project }
  ])
  await termo.addProject()
  await openPanel(termo)
  await turn(termo, true)
  await showsState(termo, long, 'Com problema')
  // They only show once they ended here.
  await row(termo, 'kafka').getByRole('button', { name: 'Parar kafka' }).click()
  await showsState(termo, 'kafka', 'Parado')
  await page.evaluate(async () => {
    const { value } = (await window.termo.state()) as { value: { projects: { id: string }[] } }
    const add = (name: string, command: string) =>
      window.termo.addService({ projectId: value.projects[0]!.id, name, command })
    const added = await add('um-serviço-de-nome-muito-comprido-mesmo', 'sleep 600')
    if (added.ok) await window.termo.startService({ id: added.value.id, cols: 80, rows: 24 })
    await add('web', 'npm run dev')
  })
  await row(termo, long).getByRole('button', { name: long, exact: true }).click()
  await expect(row(termo, 'postgres').locator('.cpu-bars > span').nth(2)).toBeAttached({ timeout: 20_000 })

  const inside = async (area: ReturnType<typeof panel>, buttons: ReturnType<typeof panel>) => {
    const box = (await area.boundingBox())!
    for (const button of await buttons.all()) {
      const place = (await button.boundingBox())!
      expect(place.x).toBeGreaterThanOrEqual(box.x)
      expect(place.x + place.width).toBeLessThanOrEqual(box.x + box.width)
    }
  }
  await atEachSize(termo, 'conteineres-painel', () => inside(panel(termo), panel(termo).getByRole('button')))
  await page.keyboard.press('Control+Shift+G')
  const table = page.getByRole('region', { name: 'Monitor' }).getByRole('region', { name: 'Serviços' })
  await expect(table.getByRole('row')).toHaveCount(9)
  await atEachSize(termo, 'conteineres-monitor', async () => {
    await table.scrollIntoViewIfNeeded()
    await inside(table, table.getByRole('button'))
    // No column goes over the next one.
    for (const cell of await table.locator('td, th').all()) {
      expect(await cell.evaluate((cell) => cell.scrollWidth - cell.clientWidth)).toBeLessThanOrEqual(0)
    }
  })
  await page.getByRole('button', { name: 'Configurações', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await atEachSize(termo, 'conteineres-configuracoes', async () => {})
})
