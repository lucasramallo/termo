// What agents ask to start, and what they leave running, with a real engine. The
// agents are stand-ins that call the real `termod service` from their sessions.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TermoApi } from '../src/shared/api'
import { agentRuns, answerOf, apply, freePort, startAgent, turn } from './agent'
import { atEachSize, expect, isAlive, pressService, type Termo, test } from './fixtures'

declare const window: { termo: TermoApi }

const panel = ({ page }: Termo) => page.getByRole('region', { name: 'Painel' })
const row = (termo: Termo, name: string) => panel(termo).getByRole('article', { name, exact: true })
const toast = ({ page }: Termo) => page.getByRole('status', { name: 'Avisos' })
const request = ({ page }: Termo) => page.getByRole('dialog', { name: 'Autorizar serviços' })
const strip = (termo: Termo) => termo.pane('claude').locator('.request-strip')

test('shows what an agent wants to start, and starts all of it once it is allowed', async ({ termo }) => {
  const { docker, page } = termo
  const port = await freePort()
  mkdirSync(termo.file('back'))
  writeFileSync(termo.file('compose.yaml'), 'services: {}\n')
  docker.offer([{ service: 'db', folder: termo.project }])
  const session = await startAgent(termo)
  const command = `echo "a  b" && exec python3 -m http.server --bind 127.0.0.1 ${port}`
  await apply(termo, session, 'pedido', {
    environment: 'Loja',
    services: [{ name: 'api', folder: termo.file('back'), command, port, needs: ['db'] }],
    containers: [{ name: 'db', folder: termo.project }]
  })

  // It is announced, and what is typed still goes to the terminal.
  await expect(strip(termo)).toContainText('Claude Code pede para iniciar 1 serviço e 1 contêiner')
  await expect(request(termo)).toHaveCount(0)
  await expect(termo.pane('claude').locator('textarea')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await termo.state()).requests?.length).toBe(1)
  expect((await termo.agentOf(session))?.detail).toBe('Autorizar serviços')
  await atEachSize(termo, 'pedido-faixa', () => expect(strip(termo).getByRole('button')).toBeInViewport({ ratio: 1 }))
  await page.getByRole('button', { name: /^Agora/ }).click()
  await atEachSize(termo, 'pedido-agora', () => expect(page.getByRole('button', { name: 'Ver pedido de claude' })).toBeVisible())
  await page.getByRole('button', { name: 'Ver pedido de claude' }).dblclick()

  const dialog = request(termo)
  const shown = dialog.getByRole('article', { name: 'api' }).locator('.request-command')
  expect(await shown.evaluate((code) => (code as unknown as { textContent: string }).textContent)).toBe(command)
  expect(existsSync(termo.file('pedido.answer'))).toBe(false)
  // Enter answers nothing.
  await page.keyboard.press('Enter')
  await atEachSize(termo, 'pedido', async () => {
    for (const name of ['Autorizar e iniciar', 'Recusar', 'Decidir depois']) {
      await expect(dialog.getByRole('button', { name })).toBeInViewport({ ratio: 1 })
    }
  })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect((await termo.state()).services).toEqual([])
  await page.getByRole('button', { name: 'Ver pedido de claude' }).click()
  // Not all of it is in sight in the small window. The list has the focus.
  const accept = dialog.getByRole('button', { name: 'Autorizar e iniciar' })
  await expect(dialog.getByRole('button', { name: 'Recusar' })).toBeEnabled()
  await expect(accept).toBeDisabled()
  await page.keyboard.press('End')
  // Only what is on screen can be allowed.
  const { id } = (await termo.state()).requests![0]!
  const stale = await page.evaluate((id) => window.termo.answerRequest(id, true, 'other'), id)
  expect(stale).toMatchObject({ ok: false, code: 'request_changed' })
  expect((await termo.state()).services).toEqual([])
  await accept.click()

  const group = panel(termo).getByRole('region', { name: 'Ambiente Loja' })
  await expect(group).toBeFocused()
  await expect(group.locator('.environment-state')).toHaveText('Rodando', { timeout: 20_000 })
  expect(await answerOf(termo, 'pedido')).toMatchObject({ environment: 'Loja' })
  expect((await termo.state()).services).toMatchObject([{ name: 'api', command, folder: 'back', port }])
  expect((await termo.state()).requests).toEqual([])

  // Another request for the same environment shows what starts along with it.
  await page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Terminais' }).click()
  await termo.pane('claude').locator('textarea').focus()
  await apply(termo, session, 'mais', { environment: 'Loja', services: [{ name: 'fila', folder: termo.project, command: 'sleep 600' }] })
  await strip(termo).getByRole('button').click()
  await expect(dialog.getByRole('heading', { name: 'Também iniciam, por já estarem no ambiente' })).toBeVisible()
  await expect(dialog.getByRole('article', { name: 'api' })).toContainText(`http.server --bind 127.0.0.1 ${port}`)
  await expect(dialog.getByRole('article', { name: 'db' })).toContainText(termo.project)
  await atEachSize(termo, 'pedido-tambem', () => expect(dialog.getByRole('heading', { name: /^Também/ })).toBeAttached())
  await dialog.getByRole('button', { name: 'Recusar' }).click()
  expect(await answerOf(termo, 'mais')).toHaveProperty('refused')
})

test('shows letters in the order in which they are written, and spaces as they are', async ({ termo }) => {
  const session = await startAgent(termo)
  await apply(termo, session, 'pedido', { services: [{ name: 'api', folder: termo.project, command: 'sleep   600' }] })
  await strip(termo).getByRole('button').click()
  const command = request(termo).locator('.request-command')
  await expect(command).toHaveCSS('unicode-bidi', 'bidi-override')
  await expect(command).toHaveCSS('direction', 'ltr')
  await expect(command).toHaveCSS('white-space', 'pre-wrap')
  // The engine may refuse them: the page is what is looked at.
  const places = await command.evaluate((element) => {
    const page = globalThis as unknown as { document: any }
    element.textContent = 'rm \u05d0(\u05d1) 1  \u0627\u0628<x'
    const [text] = element.childNodes as unknown as [{ length: number }]
    return Array.from({ length: text.length }, (_, at) => {
      const range = page.document.createRange()
      range.setStart(text, at)
      range.setEnd(text, at + 1)
      return range.getBoundingClientRect().left as number
    })
  })
  expect(places).toEqual([...places].sort((a, b) => a - b))
  expect(new Set(places).size).toBe(places.length)
  await termo.page.keyboard.press('Escape')
})

test('takes a no, follows what changes meanwhile, and closes when nobody waits', async ({ termo }) => {
  const { page } = termo
  const session = await startAgent(termo)
  const item = (name: string, command = `exec -a ${name} sleep 600`) => ({ name, folder: termo.project, command })
  await apply(termo, session, 'um', { services: [item('api')] })
  await strip(termo).getByRole('button').click()
  await request(termo).getByRole('button', { name: 'Recusar' }).click()
  await expect(request(termo)).toHaveCount(0)
  await expect(termo.pane('claude').locator('textarea')).toBeFocused()
  expect(await answerOf(termo, 'um')).toHaveProperty('refused')
  await expect(strip(termo)).toHaveCount(0)
  expect((await termo.state()).services).toEqual([])

  // One of each kind, with something that is running and a folder that is new.
  const project = (await termo.state()).projects[0]!.id
  const add = (name: string, command: string) =>
    page.evaluate((service) => window.termo.addService(service), { projectId: project, name, command, folder: '', port: null })
  const worker = await add('worker', 'exec sleep 700')
  if (!worker.ok) throw new Error(worker.message)
  await page.evaluate((id) => window.termo.startService({ id, cols: 80, rows: 24 }), worker.value.id)
  const away = join(termo.root, 'outra-pasta')
  mkdirSync(away)
  await apply(termo, session, 'dois', {
    services: [
      item('worker', 'exec sleep 800'),
      { ...item('site', `make dev ${'--com-uma-opcao-longa '.repeat(12)}fim`), folder: away },
      ...['api', 'fila', 'agenda', 'painel', 'busca'].map((name) => item(name))
    ]
  })
  await strip(termo).getByRole('button').click()
  const dialog = request(termo)
  await expect(dialog.getByRole('article', { name: 'worker' })).toContainText('Reinicia: está rodando agora')
  await expect(dialog.getByRole('list', { name: 'Pastas que viram projetos no Termo' })).toHaveText(away)
  await atEachSize(termo, 'pedido-grande', async () => {
    await expect(dialog.getByRole('button', { name: 'Autorizar e iniciar' })).toBeInViewport({ ratio: 1 })
    await expect(dialog).toContainText('Há mais abaixo.')
  })
  const end = dialog.getByRole('article', { name: 'busca' })
  await end.scrollIntoViewIfNeeded()
  await dialog.locator('.request-items').press('End')
  await expect(dialog).not.toContainText('Há mais abaixo.')

  await add('api', 'exec -a api sleep 600')
  await expect(dialog.getByRole('status')).toContainText('O pedido mudou')
  await expect(dialog.getByRole('article', { name: 'api' })).toContainText('Sem mudança')
  await atEachSize(termo, 'pedido-mudou', () => expect(dialog.getByRole('status')).toBeInViewport({ ratio: 1 }))
  // As from another window.
  await turn(termo, false)
  await expect(dialog).toHaveCount(0)
  await expect(toast(termo)).toContainText('O pedido de claude não espera mais.')
  // It may have asked again by then.
  await expect.poll(() => termo.read('dois.answer')).toMatch(/were turned off|services are off/)
  await expect(strip(termo)).toHaveCount(0)

  await turn(termo, true)
  await apply(termo, session, 'tres', { services: [item('novo')] })
  await strip(termo).getByRole('button').click()
  await expect(dialog).toBeVisible()
  await page.evaluate((id) => window.termo.closeSession(id), session)
  await expect(dialog).toHaveCount(0)
  await expect(toast(termo)).toContainText('não espera mais.')
  expect((await termo.state()).services?.map(({ name }) => name)).toEqual(['worker', 'api'])
})

test('shows the whole of a command that an agent chose, which no key sends by itself', async ({ termo }) => {
  const { page } = termo
  const port = await freePort()
  const session = await startAgent(termo)
  // A program can call itself anything.
  const title = `true server.js; touch pwned; exec sleep 600; : ${'--config=./config/development/app.json '.repeat(6)}`.trim()
  const serve = `import http.server; http.server.HTTPServer(('127.0.0.1', ${port}), http.server.SimpleHTTPRequestHandler).serve_forever()`
  writeFileSync(termo.file('srv.py'), `${serve}\n`)
  writeFileSync(termo.file('run.sh'), `exec -a '${title}' python3 <srv.py >/dev/null 2>&1\n`)
  await agentRuns(termo, session, 'setsid bash run.sh </dev/null >/dev/null 2>&1 &')
  await expect.poll(async () => (await termo.state()).detected?.length, { timeout: 20_000 }).toBe(1)
  const { name } = (await termo.state()).detected![0]!
  await page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Painel' }).click()
  const line = row(termo, name).getByRole('button', { name: /^true server\.js/ })
  await expect(line).toHaveAttribute('aria-expanded', 'false')
  await expect(line).toHaveCSS('text-overflow', 'ellipsis')
  await atEachSize(termo, 'detectado-cortado', () => expect(line).toBeVisible())
  const isWhole = (element: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number }) =>
    element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
  expect(await line.evaluate(isWhole)).toBe(false)
  await line.click()
  await expect(line).toHaveAttribute('aria-expanded', 'true')
  expect(await line.evaluate(isWhole)).toBe(true)
  await atEachSize(termo, 'detectado-inteiro', () => expect(line).toBeVisible())

  await row(termo, name).getByRole('button', { name: /^Transformar/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Transformar em serviço' })
  const field = dialog.getByRole('textbox', { name: 'Comando do serviço' })
  await expect(dialog.getByRole('button', { name: 'Parar e transformar' })).toBeEnabled()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  // The engine only knows a title, which is no command.
  await expect(field).toHaveValue('')
  await expect(dialog).toContainText('O programa se apresenta como true server.js; touch pwned')
  await atEachSize(termo, 'detectado-titulo', () => expect(field).toBeVisible())
  await field.fill(title)
  await atEachSize(termo, 'detectado-comando', async () => {
    await field.scrollIntoViewIfNeeded()
    expect(await field.evaluate(isWhole)).toBe(true)
  })
  // In the order in which it is written, whatever the letters are.
  await field.fill('rm \u05d0(\u05d1) 1  \u0627\u0628<x')
  await expect(field).toHaveCSS('unicode-bidi', 'bidi-override')
  await atEachSize(termo, 'detectado-letras', () => expect(field).toBeVisible())
  await page.keyboard.press('Escape')
  expect((await termo.state()).services).toEqual([])
  expect(existsSync(termo.file('pwned'))).toBe(false)
})

test('shows a server that an agent left running, stops it and puts a service in its place', async ({ termo }) => {
  const { page } = termo
  const [one, two] = [await freePort(), await freePort()]
  mkdirSync(termo.file('web'))
  const session = await startAgent(termo)
  const leave = (port: number, folder: string) =>
    `cd ${folder}; setsid sh -c 'echo $$ >${termo.file(`pid-${port}`)}; exec python3 -m http.server --bind 127.0.0.1 ${port}' </dev/null >/dev/null 2>&1 &`
  await agentRuns(termo, session, leave(one, 'web'))
  await termo.expectStatus(session, 'working')
  await agentRuns(termo, session, leave(two, '.'))
  await expect.poll(async () => (await termo.state()).detected?.length, { timeout: 20_000 }).toBe(2)
  const pidOf = (port: number) => Number(readFileSync(termo.file(`pid-${port}`), 'utf8'))
  const nameOf = async (port: number) => (await termo.state()).detected!.find(({ ports }) => ports.includes(port))!.name

  const [first, second] = [await nameOf(one), await nameOf(two)]
  await page.getByRole('group', { name: 'O que ver do projeto' }).getByRole('button', { name: 'Painel' }).click()
  const servers = panel(termo).locator('.detected').getByRole('article')
  const serverOn = (port: number) => servers.filter({ hasText: `porta ${port}` })
  await expect(servers).toHaveCount(2)
  await expect(serverOn(one).locator('.service-memory')).toHaveText(/MB/, { timeout: 15_000 })
  await expect(serverOn(one)).toContainText('Claude Code')
  await atEachSize(termo, 'detectados-painel', () => expect(servers.last()).toBeVisible())
  await page.getByRole('button', { name: 'Monitor', exact: true }).click()
  await atEachSize(termo, 'detectados-monitor', async () => {
    const button = page.getByRole('button', { name: `Transformar ${second} em serviço` }).last()
    await button.scrollIntoViewIfNeeded()
    await expect(button).toBeInViewport({ ratio: 1 })
  })

  await page.getByRole('navigation').getByRole('button', { name: 'projeto', exact: true }).click()
  await pressService(serverOn(two).getByRole('button', { name: `Parar ${second}` }), () =>
    expect(servers).toHaveCount(1, { timeout: 15_000 })
  )
  expect(isAlive(pidOf(two))).toBe(false)
  await page.evaluate((id) => window.termo.closeSession(id), session)
  await expect(serverOn(one)).toContainText('sessão encerrada')
  expect(isAlive(pidOf(one))).toBe(true)

  const old = pidOf(one)
  await serverOn(one).getByRole('button', { name: `Transformar ${first} em serviço` }).click()
  const dialog = page.getByRole('dialog', { name: 'Transformar em serviço' })
  await expect(dialog.getByRole('textbox', { name: 'Pasta no projeto' })).toHaveValue('web')
  await expect(dialog.getByRole('textbox', { name: 'Porta esperada' })).toHaveValue(String(one))
  await atEachSize(termo, 'detectado-dialogo', async () => {
    const button = dialog.getByRole('button', { name: 'Parar e transformar' })
    await button.scrollIntoViewIfNeeded()
    await expect(button).toBeInViewport({ ratio: 1 })
  })
  await dialog.getByRole('textbox', { name: 'Nome' }).fill('site')
  await dialog.getByRole('textbox', { name: 'Comando' }).fill(`exec python3 -m http.server --bind 127.0.0.1 ${one}`)
  await dialog.getByRole('button', { name: 'Parar e transformar' }).click()
  await expect(dialog).toHaveCount(0, { timeout: 20_000 })
  expect(isAlive(old)).toBe(false)
  await expect(row(termo, 'site').getByRole('img', { name: 'Rodando' })).toBeVisible()
  await expect(panel(termo).getByRole('heading', { name: 'Logs de site' })).toBeVisible()
  await expect(servers).toHaveCount(0)
  expect((await termo.state()).services).toMatchObject([{ name: 'site', folder: 'web', port: one }])
})
