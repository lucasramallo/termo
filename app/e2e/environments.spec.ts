// The environments with a real engine, services that open ports and a `docker`
// that only reads files.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { EnvironmentItem, Result, Service, TermoApi } from '../src/shared/api'
import { atEachSize, expect, pressService, type Termo, test } from './fixtures'

declare const window: { termo: TermoApi }

const panel = ({ page }: Termo) => page.getByRole('region', { name: 'Painel' })
const group = (termo: Termo, name = 'Loja') => panel(termo).getByRole('region', { name: `Ambiente ${name}`, exact: true })
const row = (termo: Termo, name: string) => group(termo).getByRole('article', { name, exact: true })
const toast = ({ page }: Termo) => page.getByRole('status', { name: 'Avisos' })
const showsState = (termo: Termo, name: string, state: string) =>
  expect(row(termo, name).getByRole('img', { name: state, exact: true })).toBeVisible()

async function openPanel(termo: Termo): Promise<void> {
  await termo.page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Painel' }).click()
  await expect(panel(termo)).toBeVisible()
}

/** One that nobody listens on. */
async function freePort(): Promise<number> {
  const server = await listen(0)
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

const listen = (port: number) =>
  new Promise<Server>((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })

/** Takes connections on a port, after the file `go` exists. */
const LISTENS = 'test -e go || until [ -e go ]; do sleep 0.05; done; exec python3 -m http.server --bind 127.0.0.1'

async function valueOf<T>(answer: Promise<Result<T>>): Promise<T> {
  const result = await answer
  if (!result.ok) throw new Error(result.message)
  return result.value
}

const addService = (termo: Termo, project: string, name: string, command: string, port: number | null = null) =>
  valueOf<Service>(
    termo.page.evaluate(
      async ({ project, name, command, port }) => {
        const state = await window.termo.state()
        if (!state.ok) return state
        const { id } = state.value.projects.find((each) => each.name === project)!
        return window.termo.addService({ projectId: id, name, command, folder: '', port })
      },
      { project, name, command, port }
    )
  )

const setEnvironment = (termo: Termo, name: string, items: EnvironmentItem[]) =>
  valueOf(termo.page.evaluate((change) => window.termo.setEnvironment(change), { name, items }))

const serviceItem = ({ id, name }: Service, ...needs: string[]): EnvironmentItem => ({
  key: name,
  needs,
  type: 'service',
  serviceId: id
})
const containerItem = (folder: string, service: string, ...needs: string[]) => ({
  key: service,
  needs,
  type: 'container' as const,
  folder,
  files: [] as string[],
  service
})

test('creates one, starts it in order, stops it and deletes it', async ({ termo }) => {
  const { docker, page } = termo
  const port = await freePort()
  await termo.addProject()
  await openPanel(termo)

  // A service with a port, from the form.
  await panel(termo).getByRole('button', { name: 'Adicionar serviço' }).click()
  const form = page.getByRole('dialog')
  await form.getByRole('textbox', { name: 'Comando' }).fill(`${LISTENS} ${port}`)
  await form.getByRole('textbox', { name: 'Nome' }).fill('api')
  await form.getByRole('button', { name: 'Mais opções' }).click()
  await form.getByRole('textbox', { name: 'Porta esperada' }).fill('0')
  await atEachSize(termo, 'servico-mais-opcoes', async () => {
    // In a small window, below the end of what is on screen.
    const folder = form.getByRole('textbox', { name: 'Pasta no projeto' })
    await folder.fill('')
    await page.keyboard.press('Enter')
    await expect(form.getByRole('alert')).toContainText('A porta precisa ser')
    await folder.fill('../fora')
    await page.keyboard.press('Enter')
    await expect(form.getByRole('alert')).toContainText('A pasta precisa ficar dentro do projeto.')
    await expect(form.getByRole('alert')).toBeInViewport({ ratio: 1 })
    await form.locator('.primary').scrollIntoViewIfNeeded()
    await expect(form.locator('.primary')).toBeInViewport({ ratio: 1 })
  })
  mkdirSync(termo.file('back'))
  await form.getByRole('textbox', { name: 'Porta esperada' }).fill(String(port))
  await form.getByRole('textbox', { name: 'Pasta no projeto' }).fill('back')
  await page.keyboard.press('Enter')
  await expect(form).toHaveCount(0)
  expect((await termo.state()).services).toMatchObject([{ name: 'api', folder: 'back', port }])
  const api = panel(termo).getByRole('article', { name: 'api', exact: true })
  await pressService(api.getByRole('button', { name: 'Parar api' }), () =>
    expect(api.getByRole('img', { name: 'Parado' })).toBeVisible({ timeout: 2000 })
  )

  // The containers are known to the dialog with the setting off.
  docker.set([{ service: 'db', folder: termo.project, status: 'exited' }])
  await panel(termo).getByRole('button', { name: 'Novo ambiente' }).click()
  const dialog = page.getByRole('dialog', { name: 'Novo ambiente' })
  await expect(dialog.getByRole('checkbox', { name: 'db' })).toBeVisible()
  await page.keyboard.type('Loja')
  for (const name of ['api', 'db']) await dialog.getByRole('checkbox', { name, exact: true }).check()
  await dialog.getByRole('button', { name: /^Do que api depende/ }).click()
  await dialog.getByRole('group', { name: 'api depende de' }).getByRole('checkbox', { name: 'db' }).check()
  await dialog.getByRole('button', { name: 'Criar ambiente' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(group(termo)).toContainText('Parado')
  await expect(row(termo, 'api')).toContainText('depende de db')

  docker.write('slow')
  await group(termo).getByRole('button', { name: 'Iniciar tudo: Loja' }).click()
  await showsState(termo, 'db', 'Iniciando')
  await showsState(termo, 'api', 'Esperando')
  await expect(group(termo).getByRole('button', { name: 'Parar tudo: Loja' })).toBeFocused()
  docker.remove('slow')
  await showsState(termo, 'db', 'Rodando')
  await showsState(termo, 'api', 'Iniciando')
  await expect(group(termo)).toContainText('Iniciando, 1 de 2')
  writeFileSync(termo.file('back/go'), '')
  await showsState(termo, 'api', 'Rodando')
  await expect(group(termo).locator('.environment-state')).toHaveText('Rodando')
  await expect(group(termo).getByRole('button', { name: /^Iniciar/ })).toHaveCount(0)

  // Its log is a click away.
  await row(termo, 'db').getByRole('button', { name: 'db', exact: true }).click()
  await expect.poll(() => termo.screen(panel(termo).locator('.log'))).toContain('db pronto')

  // What is running stays so without the environment.
  await group(termo).getByRole('button', { name: 'Mais ações do ambiente Loja' }).click()
  await page.getByRole('menuitem', { name: 'Excluir ambiente' }).click()
  await expect(page.getByRole('dialog')).toContainText('o que está rodando continua rodando')
  await page.keyboard.press('Escape')
  await pressService(group(termo).getByRole('button', { name: 'Parar tudo: Loja' }), () =>
    expect(group(termo).locator('.environment-state')).toHaveText('Parado', { timeout: 5000 })
  )
  expect(docker.calls('stop').length + docker.calls('compose').filter((call) => call.includes(' stop ')).length).toBe(1)
  await group(termo).getByRole('button', { name: 'Mais ações do ambiente Loja' }).click()
  await page.getByRole('menuitem', { name: 'Excluir ambiente' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Excluir' }).click()
  await expect(group(termo)).toHaveCount(0)
  await expect(api).toBeVisible()
  expect((await termo.state()).environments).toEqual([])
})

test('says what went wrong, what waited for it, and starts only what is missing', async ({ termo }) => {
  const { docker, page } = termo
  const port = await freePort()
  writeFileSync(termo.file('compose.yaml'), 'services: {}\n')
  await termo.addProject()
  docker.offer([{ service: 'db', folder: termo.project }])
  docker.write('wait-db')
  writeFileSync(termo.file('go'), '')
  const api = await addService(termo, 'projeto', 'api', `${LISTENS} ${port}`, port)
  const site = await addService(termo, 'projeto', 'site', 'exec sleep 600')
  await setEnvironment(termo, 'Loja', [
    containerItem(termo.project, 'db'),
    serviceItem(api, 'db'),
    serviceItem(site, 'api')
  ])
  await openPanel(termo)
  await expect(row(termo, 'db').getByRole('button', { name: /^(Iniciar|Parar)/ })).toHaveCount(0)
  const other = await listen(port)
  await group(termo).getByRole('button', { name: 'Iniciar tudo: Loja' }).click()
  await expect(row(termo, 'db')).toContainText('Baixando a imagem.')
  // From another screen it is told once, and the Monitor keeps a sign of it.
  await page.getByRole('button', { name: /^Agora/ }).click()
  docker.remove('wait-db')
  await expect(toast(termo)).toHaveText('O ambiente Loja não iniciou por completo. Falhou: api.')
  await page.getByRole('button', { name: 'Monitor, falha no ambiente Loja' }).click()
  const problems = page.getByRole('region', { name: 'Serviços' }).getByRole('list', { name: 'Problemas do ambiente Loja' })
  await expect(problems).toContainText(new RegExp(`api A porta ${port} já está em uso por .*Encerre quem usa a porta`))
  await expect(problems).toContainText('Por isso não iniciou: site.')
  await atEachSize(termo, 'ambiente-falha-monitor', () => expect(problems).toBeVisible())

  await page.keyboard.press('Control+Shift+K')
  await page.keyboard.type('loja')
  await page.getByRole('option', { name: /Ambiente · / }).click()
  await expect(group(termo)).toBeFocused()
  await atEachSize(termo, 'ambiente-falha-painel', () => expect(group(termo)).toBeInViewport())
  await new Promise((resolve) => other.close(resolve))
  await group(termo).getByRole('button', { name: 'Iniciar o que falta: Loja' }).click()
  await expect(group(termo).locator('.environment-state')).toHaveText('Rodando')
  expect(docker.ups()).toHaveLength(1)
  await expect(page.getByRole('button', { name: 'Monitor', exact: true })).toBeVisible()
})

test('takes out in the Monitor what cannot start, and then the environment', async ({ termo }) => {
  const { docker, page } = termo
  await termo.addProject()
  const files = ['compose.yaml', 'more.yaml'].map((name) => termo.file(name))
  for (const file of files) writeFileSync(file, 'services: {}\n')
  docker.set([{ service: 'db', folder: termo.project, files }])
  const api = await addService(termo, 'projeto', 'api', 'exec sleep 600')
  const db = containerItem(termo.project, 'db')
  await setEnvironment(termo, 'Loja', [
    { ...db, files: files.slice(0, 1) },
    { ...db, key: 'db-2', files },
    serviceItem(api, 'db-2')
  ])
  await page.getByRole('button', { name: 'Monitor', exact: true }).click()
  const table = page.getByRole('region', { name: 'Serviços' })
  const names = table.locator('.environment-lines .service-name')
  await expect(names).toHaveText(['db', 'db', 'api'])
  await table.getByRole('button', { name: /^Iniciar .*: Loja$/ }).click()
  const problems = table.getByRole('list', { name: 'Problemas do ambiente Loja' })
  await expect(problems).toContainText('foi criado com outros arquivos do Compose')
  await expect(table.getByRole('button', { name: 'Parar api' })).toBeVisible()
  await atEachSize(termo, 'ambiente-remover-item', async () => {
    await problems.scrollIntoViewIfNeeded()
    await expect(problems).toBeInViewport({ ratio: 1 })
  })
  await problems.getByRole('button', { name: 'Remover db do ambiente Loja' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Remover' }).click()
  await expect(names).toHaveText(['db', 'api'])
  await expect(problems).toHaveCount(0)
  await expect(table.locator('.environment-state')).toHaveText('Rodando')
  expect((await termo.state()).environments![0]!.items.map(({ key, needs }) => [key, needs])).toEqual([['db-2', []], ['api', ['db-2']]])

  await pressService(table.getByRole('button', { name: 'Parar tudo: Loja' }), () =>
    expect(table.locator('.environment-state')).toHaveText('Parado', { timeout: 5000 })
  )
  const remove = table.getByRole('button', { name: 'Excluir o ambiente Loja' })
  await atEachSize(termo, 'ambiente-excluir', async () => {
    await remove.scrollIntoViewIfNeeded()
    await expect(remove).toBeInViewport({ ratio: 1 })
  })
  await remove.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Excluir' }).click()
  await expect(table.locator('.environment-lines')).toHaveCount(0)
  // Out of it, one can be deleted here too.
  await table.getByRole('button', { name: 'Mais ações de api' }).click()
  await page.getByRole('menuitem', { name: 'Excluir' }).click()
  await expect(table.getByText('api', { exact: true })).toHaveCount(0)
  expect(docker.calls('').filter((call) => /\b(rm|down|prune|kill)\b/.test(call))).toEqual([])
})

test('changes one, and shows in both what two of them share', async ({ termo }) => {
  const { docker, page } = termo
  writeFileSync(termo.file('compose.yaml'), 'services: {}\n')
  await termo.addProject()
  docker.offer([{ service: 'db', folder: termo.project }])
  const api = await addService(termo, 'projeto', 'api', 'exec sleep 600')
  const site = await addService(termo, 'projeto', 'site', 'exec sleep 601')
  const db = containerItem(termo.project, 'db')
  const { id } = await setEnvironment(termo, 'Loja', [db, serviceItem(api, 'db')])
  await setEnvironment(termo, 'Filas', [db, serviceItem(site, 'db')])
  await openPanel(termo)
  const rowIn = (environment: string, name: string) => group(termo, environment).getByRole('article', { name, exact: true })
  const runs = (environment: string, name: string) => rowIn(environment, name).getByRole('img', { name: 'Rodando' })

  await group(termo).getByRole('button', { name: 'Iniciar tudo: Loja' }).click()
  for (const environment of ['Loja', 'Filas']) await expect(runs(environment, 'db')).toBeVisible()
  await expect(group(termo).locator('.environment-state')).toHaveText('Rodando')
  await expect(group(termo, 'Filas').locator('.environment-state')).toHaveText('1 de 2 rodando')
  await expect(rowIn('Filas', 'site').getByRole('img', { name: 'Parado' })).toBeVisible()
  await group(termo, 'Filas').getByRole('button', { name: 'Iniciar o que falta: Filas' }).click()
  await expect(group(termo, 'Filas').locator('.environment-state')).toHaveText('Rodando')
  expect(docker.ups()).toHaveLength(1)

  // It is changed with all of it running, which goes on.
  await group(termo).getByRole('button', { name: 'Mais ações do ambiente Loja' }).click()
  await page.getByRole('menuitem', { name: 'Editar' }).click()
  const dialog = page.getByRole('dialog', { name: 'Editar ambiente' })
  await expect(dialog.getByRole('checkbox', { name: 'db', exact: true })).toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: 'site', exact: true })).not.toBeChecked()
  await dialog.getByRole('textbox', { name: 'Nome', exact: true }).fill('Vendas')
  await dialog.getByRole('checkbox', { name: 'site', exact: true }).check()
  await dialog.getByRole('button', { name: /^Do que api depende/ }).click()
  await dialog.getByRole('group', { name: 'api depende de' }).getByRole('checkbox', { name: 'db' }).uncheck()
  await dialog.getByRole('button', { name: 'Salvar' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(group(termo)).toHaveCount(0)
  await expect(group(termo, 'Vendas').locator('.environment-state')).toHaveText('Rodando')
  for (const environment of ['Vendas', 'Filas']) await expect(runs(environment, 'site')).toBeVisible()
  await expect(rowIn('Vendas', 'api')).not.toContainText('depende de')
  const changed = (await termo.state()).environments!.find((environment) => environment.id === id)!
  expect(changed).toMatchObject({ name: 'Vendas', items: [{ needs: [] }, { needs: [] }, { needs: [] }] })

  // What the other one uses goes on, and it says why.
  await pressService(group(termo, 'Filas').getByRole('button', { name: 'Parar tudo: Filas' }), () =>
    expect(rowIn('Filas', 'db')).toContainText('Vendas', { timeout: 2000 })
  )
  for (const name of ['db', 'site']) {
    await expect(rowIn('Filas', name)).toContainText('Vendas')
    await expect(runs('Vendas', name)).toBeVisible()
  }
  await pressService(group(termo, 'Vendas').getByRole('button', { name: 'Parar tudo: Vendas' }), () =>
    expect(rowIn('Vendas', 'api').getByRole('img', { name: 'Parado' })).toBeVisible({ timeout: 5000 })
  )
})

test('fits in every size with many items, of more than a project', async ({ termo }) => {
  const { docker, page } = termo
  await termo.addProject('blog')
  await termo.addProject()
  const away = join(termo.root, 'infra')
  mkdirSync(away)
  docker.set([
    { service: 'postgres', folder: away, port: 5433, health: 'healthy' },
    { service: 'redis', folder: away, status: 'exited' }
  ])
  const services: Service[] = []
  for (const [project, name] of [
    ['projeto', 'api'],
    ['projeto', 'worker'],
    ['blog', 'site-institucional-com-nome-longo']
  ] as const) {
    services.push(await addService(termo, project, name, 'exec sleep 600', name === 'api' ? 3000 : null))
  }
  for (let count = 1; count <= 45; count += 1) services.push(await addService(termo, 'blog', `fila-${count}`, 'exec sleep 600'))
  const [api, worker, site, ...queues] = services as [Service, Service, Service, ...Service[]]
  await setEnvironment(termo, 'Loja', [
    { ...containerItem(away, 'postgres') },
    serviceItem(api, 'postgres'),
    serviceItem(worker, 'postgres', 'api'),
    serviceItem(site, 'api')
  ])
  await setEnvironment(termo, 'Filas', [containerItem(away, 'redis'), ...queues.map((queue) => serviceItem(queue, 'redis'))])
  await openPanel(termo)
  await expect(row(termo, 'postgres')).toBeVisible()
  await expect(group(termo, 'Filas')).toHaveCount(0)
  await atEachSize(termo, 'ambiente-painel', () => expect(group(termo)).toBeInViewport())

  await panel(termo).getByRole('button', { name: 'Novo ambiente' }).click()
  const dialog = page.getByRole('dialog', { name: 'Novo ambiente' })
  await expect(dialog.getByRole('checkbox', { name: 'redis' })).toBeVisible()
  await page.keyboard.type('Tudo')
  for (const name of ['api', 'worker', 'postgres']) await dialog.getByRole('checkbox', { name, exact: true }).check()
  await dialog.getByRole('button', { name: /^Do que worker depende/ }).click()
  const needs = dialog.getByRole('group', { name: 'worker depende de' })
  for (const name of ['api', 'postgres']) await needs.getByRole('checkbox', { name }).check()
  await atEachSize(termo, 'ambiente-dialogo', async () => {
    await expect(dialog.getByRole('button', { name: 'Criar ambiente' })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('textbox', { name: 'Nome', exact: true })).toBeInViewport({ ratio: 1 })
  })
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Monitor', exact: true }).click()
  await atEachSize(termo, 'ambiente-monitor', async () => {
    for (const name of ['Filas', 'Loja']) {
      const heading = page.getByRole('heading', { name, exact: true })
      await heading.evaluate((each) => (each as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: 'start' }))
      await expect(heading).toBeInViewport()
    }
  })
  expect(existsSync(termo.file('go'))).toBe(false)
})
