// "Sobe o Revenue": what an agent asks for as one environment, from the first time
// to the next ones. The engine is real, and `docker` only reads files.

import { mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, join } from 'node:path'
import type { TermoApi } from '../src/shared/api'
import { answerOf, apply, freePort, newAgent, send, startAgent } from './agent'
import { atEachSize, expect, pressService, type Termo, test } from './fixtures'

declare const window: { termo: TermoApi }

const panel = ({ page }: Termo) => page.getByRole('region', { name: 'Painel' })
const group = (termo: Termo) => panel(termo).getByRole('region', { name: 'Ambiente Revenue', exact: true })
const row = (termo: Termo, name: string) => group(termo).getByRole('article', { name, exact: true })
const shows = (termo: Termo, name: string, state: string) =>
  expect(row(termo, name).getByRole('img', { name: state, exact: true })).toBeVisible({ timeout: 15_000 })
const whole = (termo: Termo, state: string) =>
  expect(group(termo).locator('.environment-state')).toHaveText(state, { timeout: 20_000 })
const openPanel = async (termo: Termo) => {
  await termo.page.getByRole('navigation').getByRole('button', { name: 'projeto', exact: true }).click()
  await termo.page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Painel' }).click()
}

/** In a small window the log is below what is in sight, where a terminal draws nothing. */
const enlarge = (termo: Termo) =>
  termo.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1600, 900))

const answers = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection(port, '127.0.0.1')
    socket.once('error', () => resolve(false))
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })

const UP = ['postgres', 'redis', 'iam', 'api', 'worker']

test('an agent brings up a whole system, which stays when the agent and the window are gone', async ({ termo }) => {
  test.setTimeout(150_000)
  const { docker } = termo
  const [iamPort, apiPort, dbPort] = [await freePort(), await freePort(), await freePort()]
  // Not in Termo yet.
  const iam = join(termo.root, 'iam')
  for (const folder of [iam, join(iam, '.git'), termo.file('api'), termo.file('worker')]) mkdirSync(folder)
  writeFileSync(termo.file('compose.yaml'), 'services: {}\n')
  const folder = termo.project
  docker.set([{ service: 'mailhog', folder }])
  docker.offer([
    { service: 'postgres', folder, health: 'healthy', port: dbPort, cpu: 7, log: 'aceita conexões' },
    { service: 'redis', folder },
    { service: 'iam-init', folder }
  ])
  // Only what Compose says of its files tells that it is one that has to end.
  const over = { 'iam-init': { condition: 'service_completed_successfully' } }
  docker.write('config', JSON.stringify({ services: { iam: { depends_on: over } } }))
  for (const name of ['once-iam-init', 'hold-iam-init', 'wait-postgres']) docker.write(name)

  // Of the project, and not of the environment.
  const session = await startAgent(termo)
  const { projects } = await termo.state()
  const docs = await termo.page.evaluate(async (projectId) => {
    const added = await window.termo.addService({ projectId, name: 'docs', command: 'exec sleep 900', folder: '', port: null })
    return added.ok ? window.termo.startService({ id: added.value.id, cols: 80, rows: 24 }) : added
  }, projects[0]!.id)
  expect(docs).toMatchObject({ ok: true })

  // Each one waits for its file `go`, and says so first.
  const serve = (name: string, port: number) =>
    `echo "${name} no ar"; until [ -e go ]; do sleep 0.05; done; exec python3 -m http.server --bind 127.0.0.1 ${port}`
  const asked = {
    environment: 'Revenue',
    containers: [
      { name: 'postgres', folder },
      { name: 'redis', folder },
      { name: 'iam-init', folder, needs: ['postgres'] }
    ],
    services: [
      { name: 'iam', folder: iam, command: serve('iam', iamPort), port: iamPort, needs: ['iam-init', 'redis'] },
      { name: 'api', folder: termo.file('api'), command: serve('api', apiPort), port: apiPort, needs: ['iam', 'postgres'] },
      { name: 'worker', folder: termo.file('worker'), command: 'echo "worker no ar"; exec sleep 900', needs: ['api'] }
    ]
  }
  await apply(termo, session, 'sobe', asked)

  await termo.pane('claude').locator('.request-strip').getByRole('button').click()
  const dialog = termo.page.getByRole('dialog', { name: 'Autorizar serviços' })
  await expect(dialog.getByRole('list', { name: 'Pastas que viram projetos no Termo' })).toHaveText(iam)
  await expect(dialog.locator('.request-items').getByRole('article')).toHaveCount(6)
  await atEachSize(termo, 'revenue-pedido', () =>
    expect(dialog.getByRole('button', { name: 'Autorizar e iniciar' })).toBeInViewport({ ratio: 1 })
  )
  // Nothing before the answer of the person.
  expect(docker.ups()).toEqual([])
  await termo.page.keyboard.press('End')
  await dialog.getByRole('button', { name: 'Autorizar e iniciar' }).click()

  // Each one only after what it needs.
  await shows(termo, 'redis', 'Rodando')
  await shows(termo, 'postgres', 'Iniciando')
  await shows(termo, 'iam-init', 'Esperando')
  docker.remove('wait-postgres')
  await shows(termo, 'postgres', 'Rodando')
  await shows(termo, 'iam-init', 'Iniciando')
  for (const name of ['iam', 'api', 'worker']) await shows(termo, name, 'Esperando')
  await atEachSize(termo, 'revenue-iniciando', () => expect(row(termo, 'iam-init')).toBeVisible())
  docker.remove('hold-iam-init')
  await expect(row(termo, 'iam-init')).toContainText('Terminou.')
  await shows(termo, 'iam', 'Iniciando')
  await shows(termo, 'api', 'Esperando')
  writeFileSync(join(iam, 'go'), '')
  await shows(termo, 'iam', 'Rodando')
  await shows(termo, 'api', 'Iniciando')
  await shows(termo, 'worker', 'Esperando')
  writeFileSync(termo.file('api/go'), '')

  const isUp = async () => {
    for (const name of UP) await shows(termo, name, 'Rodando')
    await whole(termo, 'Rodando')
    for (const port of [iamPort, apiPort]) expect(await answers(port)).toBe(true)
  }
  await isUp()
  const ups = docker.ups()
  expect(ups.map((call) => call.split(' ').at(-1)).sort()).toEqual(['iam-init', 'postgres', 'redis'])
  expect(ups.at(-1)).toMatch(/ iam-init$/)
  expect(await answerOf(termo, 'sobe')).toMatchObject({ environment: 'Revenue', items: { length: 6 } })
  const { projects: after, services } = await termo.state()
  expect(after.map(({ path }) => basename(path))).toEqual(['projeto', 'iam'])
  expect(services?.map(({ name }) => name).sort()).toEqual(['api', 'docs', 'iam', 'worker'])

  // What it is doing.
  const isSeen = async () => {
    await expect(row(termo, 'api')).toContainText(String(apiPort))
    await expect(row(termo, 'iam')).toContainText(String(iamPort))
    await expect(row(termo, 'postgres')).toContainText(String(dbPort))
    await expect(row(termo, 'postgres').locator('.service-cpu')).toHaveText('CPU 7%', { timeout: 15_000 })
    await expect(row(termo, 'postgres').locator('.service-memory')).toHaveText(/6[47] MB/)
    await expect(row(termo, 'api').locator('.service-cpu')).toHaveText(/\d%/, { timeout: 15_000 })
    await expect(row(termo, 'api').locator('.service-memory')).toHaveText(/\d.*MB/)
    for (const [name, text] of [['api', 'api no ar'], ['postgres', 'aceita conexões'], ['iam-init', 'iam-init pronto']] as const) {
      await row(termo, name).getByRole('button', { name, exact: true }).click()
      await expect(panel(termo).getByRole('heading', { name: `Logs de ${name}` })).toBeVisible()
      await expect.poll(() => termo.screen(panel(termo).locator('.log'))).toContain(text)
    }
  }
  await enlarge(termo)
  await isSeen()
  await atEachSize(termo, 'revenue-rodando', () => expect(group(termo)).toBeInViewport())

  const runs = async () => (await termo.state()).sessions.flatMap(({ id, serviceId, createdAt, status }) => (serviceId ? [[id, createdAt, status]] : []))
  const before = await runs()
  await termo.page.evaluate((id) => window.termo.closeSession(id), session)
  await expect.poll(async () => (await termo.state()).sessions.some(({ id }) => id === session)).toBe(false)
  await isUp()
  await termo.close()
  expect(await answers(apiPort)).toBe(true)
  await termo.launch()
  await enlarge(termo)
  await openPanel(termo)
  await isUp()
  await isSeen()
  expect(await runs()).toEqual(before)

  const button = (name: string) => group(termo).getByRole('button', { name: `${name}: Revenue` })
  const stopAll = async () => {
    await pressService(button('Parar tudo'), () => expect(button('Parar tudo')).toHaveCount(0, { timeout: 5000 }))
    await whole(termo, 'Parado')
    for (const port of [iamPort, apiPort]) expect(await answers(port)).toBe(false)
  }
  await stopAll()
  await atEachSize(termo, 'revenue-parado', () => expect(group(termo)).toBeInViewport())
  const { containers, services: left, sessions } = await termo.state()
  const running = containers!.filter(({ state }) => state === 'running').map(({ service }) => service)
  expect(running).toEqual(['mailhog'])
  // Stopped, and still there.
  expect(containers!.map(({ service }) => service).sort()).toEqual(['iam-init', 'mailhog', 'postgres', 'redis'])
  expect(left!.filter(({ id }) => sessions.some(({ serviceId, status }) => serviceId === id && status === 'running')).map(({ name }) => name)).toEqual(['docs'])
  const acts = docker.calls('').filter((call) => /\b(stop|restart|kill|rm|down|prune)\b/.test(call))
  expect(acts).toHaveLength(2)
  for (const act of acts) expect(act).toMatch(/\bstop\b/)

  // Nothing to authorize any more, for the person or for another agent.
  await pressService(button('Iniciar tudo'), () => expect(button('Iniciar tudo')).toHaveCount(0, { timeout: 5000 }))
  await isUp()
  expect((await termo.state()).requests).toEqual([])
  await stopAll()
  const other = await newAgent(termo, 'outro')
  await send(termo, other, 'de-novo', asked, 'outro')
  await expect.poll(async () => (await termo.state()).requests?.length || termo.read('de-novo.answer'), { timeout: 30_000 }).toMatch(/"items"/)
  await openPanel(termo)
  await isUp()
  expect((await termo.state()).services).toHaveLength(4)
  expect(docker.ups()).toHaveLength(3)
  expect(docker.calls('').filter((call) => /\b(kill|rm|down|prune)\b/.test(call))).toEqual([])
})
